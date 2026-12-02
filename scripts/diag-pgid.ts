// Feasibility probe: can a "sentinel" keep a child's process group non-empty until terminate's final SIGKILL (so the pgid cannot be reused)?
// Run with node (>= 22.6, --experimental-strip-types) or bun: `<rt> probe.ts`. Prints one JSON line per check.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rt = typeof (globalThis as any).Bun !== "undefined" ? `bun ${(globalThis as any).Bun.version}` : `node ${process.version}`;
const out = (check: string, ok: boolean, detail: unknown = {}) => console.log(JSON.stringify({ rt, os: process.platform, check, ok, detail }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const groupAlive = (pg: number) => { try { process.kill(-pg, 0); return true; } catch (e: any) { return e.code === "EPERM"; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; } };
const until = async (f: () => boolean, ms: number) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(10); } return f(); };
const exe = process.execPath, strip = rt.startsWith("node") ? ["--experimental-strip-types", "--no-warnings"] : [];
const dir = mkdtempSync(join(tmpdir(), "pgid-probe-"));

// 1. the runtime has no setpgid/setsid: the only group control is spawn({ detached: true }) (setsid), so a sentinel cannot join an existing group
const api = Object.fromEntries(["setpgid", "setsid", "getpgid", "getpgrp"].map((k) => [k, typeof (process as any)[k]]));
out("no setpgid/setsid API (a sentinel cannot join the child's group)", Object.values(api).every((t) => t === "undefined"), api);

// the wrapper: leads the group (spawned detached), starts the real command in its own group (not detached), ignores SIGTERM with a JS handler,
// relays the command's exit; with "--hold" it stays after the command ends until fd 3 closes (terminate's stop in flight)
const wrapper = join(dir, "wrap.ts");
writeFileSync(wrapper, `import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
const hold = process.argv[2] === "--hold", [cmd, ...args] = process.argv.slice(hold ? 3 : 2);
process.on("SIGTERM", () => {}); // a JS handler, not SIG_IGN: exec resets it, so the command still gets the default action
const c = spawn(cmd, args, { stdio: "inherit" });
c.on("exit", (code, sig) => {
  const leave = () => { if (sig) { process.removeAllListeners("SIGTERM"); process.kill(process.pid, sig); } else process.exit(code ?? 1); };
  if (!hold) return leave();
  const ctl = createReadStream("", { fd: 3 }); ctl.on("data", () => {}); ctl.on("close", leave); ctl.on("error", leave);
});
`);
const wrap = (hold: boolean, cmd: string, args: string[], stdio: any[] = ["pipe", "pipe", "inherit", "pipe"]) =>
  spawn(exe, [...strip, wrapper, ...(hold ? ["--hold"] : []), cmd, ...args], { stdio, detached: true });

// 2. leader leaves on the group SIGTERM, a process it started ignores it: with the sentinel the group stays (pgid not reusable) until the SIGKILL
{
  const w = wrap(true, "sh", ["-c", `sh -c 'trap "" TERM; sleep 30' & echo $!; exec sleep 30`]);
  let o = ""; w.stdout!.on("data", (d) => (o += d));
  await until(() => /\d+\n/.test(o), 5000);
  const grand = Number(o.trim()), pg = w.pid!;
  await sleep(300);
  process.kill(-pg, "SIGTERM");
  await sleep(500); // the leader command (sleep) is gone; the wrapper ignores SIGTERM; the grandchild ignores it
  const midGroup = groupAlive(pg), midWrapper = alive(pg), grandAlive = alive(grand);
  process.kill(-pg, "SIGKILL");
  const ended = await until(() => !groupAlive(pg), 3000);
  out("sentinel keeps the group until the final SIGKILL, which ends all of it", midGroup && midWrapper && grandAlive && ended, { midGroup, midWrapper, grandAlive, ended });
}

// 3. the real command still dies on SIGTERM (the wrapper's handler is not inherited), and its signal is relayed as the wrapper's
{
  const w = wrap(false, "sleep", ["30"]);
  const ex = new Promise<[number | null, string | null]>((r) => w.on("exit", (c, s) => r([c, s])));
  await sleep(300);
  process.kill(-w.pid!, "SIGTERM");
  const t = Date.now(), [code, sig] = await Promise.race([ex, sleep(3000).then(() => [-1, "timeout"] as [number, string])]);
  out("the command dies on the group SIGTERM; the parent sees SIGTERM as the exit signal", sig === "SIGTERM" && code === null, { code, sig, ms: Date.now() - t });
  try { process.kill(-w.pid!, "SIGKILL"); } catch { /* gone */ }
}

// 4. exit code relay and stdin EOF through the wrapper
{
  const w = wrap(false, "sh", ["-c", "cat >/dev/null; exit 7"]);
  const ex = new Promise<[number | null, string | null]>((r) => w.on("exit", (c, s) => r([c, s])));
  await sleep(200); w.stdin!.end("x");
  const [code, sig] = await Promise.race([ex, sleep(5000).then(() => [-1, "timeout"] as [number, string])]);
  out("stdin EOF reaches the command, and its exit code is the parent's exit code", code === 7 && sig === null, { code, sig });
}

// 5. cost of the wrapper: spawn-to-exit of `true` directly and wrapped, and the wrapper's RSS
{
  const time = (f: () => any) => { const t = performance.now(); f(); return Math.round(performance.now() - t); };
  const direct = time(() => spawnSync("true")), wrapped = time(() => spawnSync(exe, [...strip, wrapper, "true"]));
  const w = wrap(false, "sleep", ["2"], ["ignore", "ignore", "inherit", "pipe"]);
  await sleep(700);
  const rss = Number(spawnSync("ps", ["-o", "rss=", "-p", String(w.pid)], { encoding: "utf8" }).stdout.trim());
  try { process.kill(-w.pid!, "SIGKILL"); } catch { /* gone */ }
  out("cost (informational)", true, { directMs: direct, wrappedMs: wrapped, wrapperRssKB: rss });
}
process.exit(0);
