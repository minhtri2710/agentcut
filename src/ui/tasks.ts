// The task center's list: the background jobs this page started (export, prepare, play, import, package, moments, shorts) with their progress and outcome, and the ones running that another
// page started (shown, never cancelled from here). A job this page owns can be cancelled; a Play is only left (its stream closed): the server stops
// it once no page reads it, so a Play another page shares goes on. A job's events arrive in order on the stream; one that ended takes no later news.
// After the stream reconnects, /api/jobs fills in what was missed; a job the server no longer knows is lost (it restarted), and says so.
import { progressed } from "./state.ts";
import type { ApiError, Dict, Job } from "./types.ts";

export type TaskKind = "export" | "prepare" | "play" | "import" | "package" | "moments" | "shorts" | "follow";
export type Task = { id: string; kind: TaskKind; owned: boolean; status: string; progress: number; error?: ApiError; result?: Dict; url?: string;
  started: number; cancelling?: boolean; opts?: Dict };

const KEEP = 8; // finished tasks shown, newest first; older ones drop off
const list = new Map<string, Task>();
const kindOf = (k?: string): TaskKind | null => (k === "export" || k === "prepare" || k === "play" || k === "import" || k === "package" || k === "moments" || k === "shorts" || k === "follow" ? k : null);

/** the tasks, running first, then the newest */
export const tasks = (): Task[] => [...list.values()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.started - a.started);
export const runningCount = () => [...list.values()].filter((x) => x.status === "running").length;
export const task = (id: string) => list.get(id);

/** a job this page asked for: owned unless the answer joined one another request started */
export function trackTask(j: Job, opts?: Dict) {
  const kind = kindOf(j.kind);
  if (!kind) return;
  const had = list.get(j.id);
  list.set(j.id, { ...had, id: j.id, kind, owned: had?.owned || !j.joined, status: had && had.status !== "running" ? had.status : j.status, progress: j.progress,
    error: had?.error ?? j.error, result: had?.result ?? j.result, url: had?.url ?? j.url, started: j.started ?? Date.now(), opts: opts ?? had?.opts });
  trim(); progressed();
}

/** news of a job (the stream, a cancel's answer, the catch-up after a reconnect). Another page's job is shown while it runs. */
export function taskEvent(j: Job) {
  const x = list.get(j.id), kind = kindOf(j.kind);
  if (!x) {
    if (j.status !== "running" || !kind || kind === "play") return; // another page's Play is its own business: it ends when that page stops watching
    list.set(j.id, { id: j.id, kind, owned: false, status: j.status, progress: j.progress, started: j.started ?? Date.now() });
    progressed(); return;
  }
  if (x.status !== "running") return; // ended: a late event changes nothing
  if ((!x.owned || x.kind === "play") && j.status !== "running") { list.delete(j.id); progressed(); return; } // another page's job ended: that page shows how; a Play's end is the video's
  Object.assign(x, { status: j.status, progress: j.progress, error: j.error, result: j.result, url: j.url });
  if (j.status !== "running") x.cancelling = false;
  trim(); progressed();
}

export function markCancelling(id: string, on: boolean) { const x = list.get(id); if (x) { x.cancelling = on; progressed(); } }
/** a Play this page stopped watching: it is no longer this page's task (the server decides when the job ends) */
export function detach(id: string) { if (list.delete(id)) progressed(); }
export function dismiss(id: string) { const x = list.get(id); if (x && x.status !== "running" && list.delete(id)) progressed(); }

/** the jobs this page still waits on, for the catch-up after a reconnect */
export const waiting = () => [...list.values()].filter((x) => x.status === "running").map((x) => x.id);

function trim() {
  const done = [...list.values()].filter((x) => x.status !== "running").sort((a, b) => b.started - a.started);
  for (const x of done.slice(KEEP)) list.delete(x.id);
}
