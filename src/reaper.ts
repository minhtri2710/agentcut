// The reaper: an AgentCut process starts one with its first child process (proc.ts spawnChild) and lists every child it starts in a file the
// reaper reads, <parent pid>-<reaper pid>-<token>.list in the children dir; the reaper deletes it when it has reaped, and a file whose parent and
// reaper are both gone (killed together) is deleted by the next reaper setup (sweepLists). The reaper's stdin is a pipe from that process, so it reads EOF however the process ends (an exit, SIGKILL, a crash,
// TerminateProcess on Windows, where every kill is one); it then kills each child still listed and leaves. A leaf module (node: imports only).
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The children `list` names that have not exited: "+<pid>" (" g": the child leads its own process group) adds one, "-<pid>" drops it. */
export function listed(text: string): Map<number, boolean> {
  const live = new Map<number, boolean>();
  for (const line of text.split("\n")) {
    const m = /^([+-])(\d+)( g)?$/.exec(line);
    if (m) { if (m[1] === "+") live.set(Number(m[2]), !!m[3]); else live.delete(Number(m[2])); }
  }
  return live;
}

function reap(list: string) {
  let text = "";
  try { text = readFileSync(list, "utf8"); } catch { /* nothing was listed */ }
  // shortcut: a child that exited just before its parent died, with its "-" line not yet written, may have had its pid given to an unrelated
  // process by now, which this kills; the window is the gap between a child's exit and its parent's next event-loop turn. Upgrade: list a start time per pid.
  for (const [pid, group] of listed(text)) {
    if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }); // /T: its whole tree
    else try { process.kill(group ? -pid : pid, "SIGKILL"); } catch { /* already gone */ }
  }
  rmSync(list, { force: true });
  process.exit(0);
}

/** The list file of a parent and its reaper. */
export const listName = (parent: number, reaper: number, token: string) => `${parent}-${reaper}-${token}.list`;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; } };
/** Delete the lists in `dir` whose parent and reaper have both exited. A list either of them still has is kept (a reused pid keeps a file, never
 *  deletes a live one). */
export function sweepLists(dir: string) {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const f of names) {
    const m = /^(\d+)-(\d+)-[0-9a-f]+\.list$/.exec(f);
    if (m && !alive(Number(m[1])) && !alive(Number(m[2]))) rmSync(join(dir, f), { force: true });
  }
}

/** The reaper entry (this file under node/bun, and the compiled binary's `__reaper`): its list is named by `dir`, the parent's pid as the parent
 *  passed it (not process.ppid: a parent that ended before this started has made it an orphan already), its own pid and `token`. */
export function runReaper(dir: string, parent: string, token: string) {
  const list = join(dir, listName(Number(parent), process.pid, token));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => { /* a terminal's or a group's signal: only the parent's end counts */ });
  process.stdin.on("end", () => reap(list)).on("close", () => reap(list)).on("error", () => reap(list));
  process.stdin.resume();
}

const isMain = process.argv[1] && /reaper\.(ts|js)$/.test(process.argv[1]);
if (isMain) runReaper(process.argv[2], process.argv[3], process.argv[4]);
