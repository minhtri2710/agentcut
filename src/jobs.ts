// Shared background job runner for the MCP server and the UI server: crypto-random ids, bounded retention of finished jobs,
// clean cancellation vs shutdown aborts, and drain support.
import { randomBytes } from "node:crypto";
import { EditError, type Dict } from "./model.ts";

export const JOBS_KEPT = 64; // the newest finished jobs (by end) a server remembers, so a long session does not grow without bound; older ids answer not_found

export interface JobDownload { model: string; bytes: number; total_bytes: number }
export type JobStatus = "running" | "done" | "failed" | "cancelled";
export interface JobRecord extends Dict {
  id: string;
  kind: string;
  status: JobStatus;
  progress: number;
  started: number;
  finished?: number;
  result?: unknown;
  error?: Dict;
  download?: JobDownload;
}
export interface ManagedJob {
  record: JobRecord;
  ctl: AbortController;
  promise: Promise<void>;
}

/** a job that ended goes to the end of the map (a Map iterates in insertion order), so finished jobs are listed earliest-ended first; the earliest-ended beyond JOBS_KEPT go, a running job stays */
export function endJob<T extends { status?: unknown }>(jobs: Map<string, T>, id: string, job: T) {
  jobs.delete(id); jobs.set(id, job);
  const finished = [...jobs].filter(([, j]) => j.status !== "running");
  for (const [old] of finished.slice(0, Math.max(0, finished.length - JOBS_KEPT))) jobs.delete(old);
}

export const newJobId = () => randomBytes(6).toString("hex");

export interface StartJobOpts {
  kind: string;
  extra?: Dict;
  run: (progress: (done: number, total: number, download?: JobDownload) => void, signal: AbortSignal) => Promise<unknown>;
  onProgress?: (job: JobRecord, downloadChanged: boolean) => void;
  onDone?: (job: JobRecord, result: unknown) => void;
  onError?: (job: JobRecord, err: unknown) => void;
  onFinally?: (job: JobRecord) => void;
}

/** Owns background jobs (render, play, prepare) for one server instance. */
export class JobRunner {
  private readonly items = new Map<string, ManagedJob>();
  private readonly cancelled = new WeakSet<ManagedJob>();
  private shuttingDown = false;

  get(id: string): ManagedJob | undefined { return this.items.get(id); }
  hasRunning(): boolean { for (const j of this.items.values()) if (j.record.status === "running") return true; return false; }
  runningPromises(): Promise<void>[] { return [...this.items.values()].filter((j) => j.record.status === "running").map((j) => j.promise); }

  /** Record an already-finished job (e.g. a cached play draft) with the same retention policy. */
  recordDone(kind: string, extra: Dict = {}): JobRecord {
    const id = newJobId(), now = Date.now();
    const record: JobRecord = { id, kind, status: "done", progress: 1, started: now, finished: now, ...extra };
    const ctl = new AbortController();
    const managed: ManagedJob = { record, ctl, promise: Promise.resolve() };
    this.items.set(id, managed);
    this.retain(id, managed);
    return record;
  }

  start(o: StartJobOpts): ManagedJob {
    const id = newJobId();
    const ctl = new AbortController();
    const record: JobRecord = { id, kind: o.kind, status: "running", progress: 0, started: Date.now(), ...o.extra };
    const managed: ManagedJob = { record, ctl, promise: Promise.resolve() };
    this.items.set(id, managed);
    if (this.shuttingDown) ctl.abort(new EditError("the server is shutting down", "aborted"));
    managed.promise = (async () => o.run((d, n, download) => {
      record.progress = n ? +(d / n).toFixed(3) : 0;
      const changed = download?.model !== record.download?.model;
      if (download) record.download = download; else delete record.download;
      o.onProgress?.(record, changed);
    }, ctl.signal))()
      .then((res) => {
        record.status = "done";
        record.progress = 1;
        record.result = res;
        delete record.download;
        o.onDone?.(record, res);
      }, (e: any) => {
        delete record.download;
        record.error = e instanceof EditError ? e.toJSON() : { code: "internal", message: String(e?.message ?? e) };
        record.status = this.cancelled.has(managed) && record.error.code === "aborted" ? "cancelled" : "failed";
        o.onError?.(record, e);
      })
      .finally(() => {
        record.finished = Date.now();
        this.retain(id, managed);
        o.onFinally?.(record);
      });
    return managed;
  }

  /** Purposefully cancel a running job (ignored once shutting down, since shutdown fails every job with aborted). */
  cancel(id: string, why: string): ManagedJob | undefined {
    const m = this.items.get(id);
    if (!m) return undefined;
    if (m.record.status === "running" && !this.shuttingDown) {
      this.cancelled.add(m);
      m.ctl.abort(new EditError(why, "aborted"));
    }
    return m;
  }

  /** Abort all running jobs during server shutdown. */
  abortAll(reason = new EditError("the server is shutting down", "aborted")) {
    this.shuttingDown = true;
    for (const m of this.items.values()) if (m.record.status === "running") m.ctl.abort(reason);
  }

  private retain(id: string, m: ManagedJob) {
    this.items.delete(id);
    this.items.set(id, m);
    const finished = [...this.items].filter(([, x]) => x.record.status !== "running");
    for (const [old] of finished.slice(0, Math.max(0, finished.length - JOBS_KEPT))) this.items.delete(old);
  }
}
