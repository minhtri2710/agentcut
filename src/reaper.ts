// The reaper: an AgentCut process starts one with its first child process (proc.ts spawnChild) and lists every child it starts in a file the
// reaper reads, <parent pid>-<reaper pid>-<token>.list in the children dir; the reaper deletes it when it has reaped, and a file whose parent and
// reaper are both gone (killed together) is deleted by the next reaper setup (sweepLists). The reaper reads the list through the descriptor it
// was given (fd 3), never by its name, so a file deleted under an idle process (a temp cleaner) still names its children. The reaper's stdin is a pipe from that process, so it reads EOF however the process ends (an exit, SIGKILL, a crash);
// it then kills each child still listed and leaves. POSIX only: Windows needs none (proc.ts). A leaf module (node: imports only).
import { readdirSync, readSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

/** The children `list` names that have not exited: "+<pid>" (" g": the child leads its own process group) adds one, "-<pid>" drops it. */
function listed(text: string): Map<number, boolean> {
  const live = new Map<number, boolean>();
  for (const line of text.split("\n")) {
    const m = /^([+-])(\d+)( g)?$/.exec(line);
    if (m) { if (m[1] === "+") live.set(Number(m[2]), !!m[3]); else live.delete(Number(m[2])); }
  }
  return live;
}

/** The list as its parent has written it so far, read from the start of `fd` (the parent's appends move the offset they share). */
function readList(fd: number) {
  const parts: Buffer[] = [];
  for (let at = 0, n = 0; ; at += n) {
    const b = Buffer.alloc(65536);
    if (!(n = readSync(fd, b, 0, b.length, at))) return Buffer.concat(parts).toString("utf8");
    parts.push(b.subarray(0, n));
  }
}

function reap(list: string) {
  let text = "";
  try { text = readList(LIST_FD); } catch { /* nothing was listed */ }
  // shortcut: a child that exited just before its parent died, with its "-" line not yet written, may have had its pid given to an unrelated
  // process by now, which this kills; the window is the gap between a child's exit and its parent's next event-loop turn. Upgrade: list a start time per pid.
  for (const [pid, group] of listed(text)) try { process.kill(group ? -pid : pid, "SIGKILL"); } catch { /* already gone */ }
  rmSync(list, { force: true });
  process.exit(0);
}

/** The descriptor of the list in the reaper: proc.ts opens the file and passes it as stdio[3], so deleting the path (a temp cleaner) loses nothing. */
const LIST_FD = 3;

/** The list file of a parent and its reaper. */
export const listName = (parent: number, reaper: number, token: string) => `${parent}-${reaper}-${token}.list`;

/** Is process `pid` running? Only ESRCH proves a pid dead; anything else (EPERM, or an impossible pid process.kill rejects with another code) counts as
 *  alive: fail closed, so a sweep keeps what it cannot judge. */
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code !== "ESRCH"; } };
/** Delete the lists in `dir` whose parent and reaper have both exited. A list either of them still has is kept (a reused pid keeps a file, never
 *  deletes a live one). */
export function sweepLists(dir: string) {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const f of names) {
    const m = /^(\d+)-(\d+)-[0-9a-f]+\.list$/.exec(f);
    if (m && !alive(Number(m[1])) && !alive(Number(m[2]))) try { rmSync(join(dir, f), { force: true }); } catch { /* best effort: a leftover list is only a file */ }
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

const isMain = process.argv[1] && /^reaper\.(ts|js)$/.test(basename(process.argv[1])); // this file run by name, not another ending in it
if (isMain) runReaper(process.argv[2], process.argv[3], process.argv[4]);
