// The reaper: an AgentCut process starts one with its first child process (proc.ts spawnChild) and lists every child it starts in a file the
// reaper reads. The reaper's stdin is a pipe from that process, so it reads EOF however the process ends (an exit, SIGKILL, a crash,
// TerminateProcess on Windows, where every kill is one); it then kills each child still listed and leaves. A leaf module (node: imports only).
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";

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

/** The reaper entry (this file under node/bun, and the compiled binary's `__reaper`). */
export function runReaper(list: string) {
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => { /* a terminal's or a group's signal: only the parent's end counts */ });
  process.stdin.on("end", () => reap(list)).on("close", () => reap(list)).on("error", () => reap(list));
  process.stdin.resume();
}

const isMain = process.argv[1] && /reaper\.(ts|js)$/.test(process.argv[1]);
if (isMain) runReaper(process.argv[2]);
