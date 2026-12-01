// What every suite shares: the check reporter and its failure count, the ffmpeg fixture runner, and applyLatest.
// A suite still owns its tmp dir, its summary line and its exit (`process.exit(failures() ? 1 : 0)`).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import type * as Api from "./author-api.ts";

let count = 0;
/** checks that failed so far */
export const failures = () => count;

export function check(name: string, cond: unknown, info?: unknown) {
  if (cond) console.log(`  ✓ ${name}`);
  else { count++; console.log(`  ✗ ${name}`, info !== undefined ? JSON.stringify(info) : ""); }
}

/** runs ffmpeg to make a fixture; throws with its stderr when it fails */
export function ff(...args: string[]) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-nostdin", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

/** runs `f` (a rename or removal), retried while Windows still holds a file that a process which just ended read or wrote: it is released a
 *  moment after the exit (measured on CI: no process and no handle left, a retry 7 ms later succeeds). EBUSY, EPERM and ENOTEMPTY are
 *  retried every 50 ms for up to 2 s, then thrown; the wait yields, so the suite's own handles can close meanwhile */
export async function settled<T>(f: () => T): Promise<T> {
  for (let i = 0; ; i++) {
    try { return f(); }
    catch (e: any) { if (i >= 40 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(e.code)) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
}

/** removes a suite's tmp dir, through settled */
export const removeTmp = (dir: string) => settled(() => rmSync(dir, { recursive: true, force: true }));

/** apply at the project's current revision, for rows that are not about concurrency (the rows about revisions pass theirs by hand).
 *  The API is imported on first call, after the suite has set AGENTCUT_HOME / AGENTCUT_CACHE.
 *  info "json": the text summary cannot print a clip without an id, which some rows save on purpose. */
export async function applyLatest(project: string, ops: Parameters<typeof Api.apply>[1], o: { label?: string; allowInvalid?: boolean; dryRun?: boolean; author?: string; signal?: AbortSignal } = {}) {
  const api = await import("./author-api.ts");
  return api.apply(project, ops, { ...o, revision: (await api.info(project, "json")).revision });
}
