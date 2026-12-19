// The UI's Play sessions: a Play's cache name, the job it shares between pages, the stream a quick Play is read from while it renders, and when it is
// cancelled (nobody opened it, every reader left, another Play or revision replaced it). One owner, so the job, its readers and their timers end together.
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, utimesSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import * as api from "./api.ts";
import type { JobRecord, JobRunner } from "./jobs.ts";
import { EditError, resolve as resolveTimeline, totalDuration, type Dict } from "./model.ts";
import { playName } from "./preview-names.ts";
import type { Project } from "./project.ts";

/** A quick Play's stream: the file its encoder writes, the pages reading it, and the timer that cancels it once nobody does */
type Stream = { part?: string; readers: number; left?: boolean; timer?: ReturnType<typeof setTimeout> };
/** a quick Play nobody opened is cancelled after PLAY_UNOPENED_MS; one its last reader left, after PLAY_LEFT_MS, so a Play asked again for the same range
 *  after a Stop and a seek or two joins it (its first frames are written) instead of rendering it anew. At most one such Play goes on unread: a Play of
 *  another range and a new revision cancel it at once. While it goes on it takes CPU from the viewer's pictures (one draft render, at 1/4 scale). */
const PLAY_UNOPENED_MS = 10_000, PLAY_LEFT_MS = 30_000;

export function playSessions(o: { p: Project; runner: JobRunner; cacheDir: string; broadcast: (event: string, data: unknown) => void; fileUrl: (abs: string) => string; sendFile: (req: IncomingMessage, res: ServerResponse, abs: string) => void }) {
  const { p, runner, cacheDir, broadcast, fileUrl, sendFile } = o;
  const playing = new Map<string, JobRecord>(); // play output path -> running job
  // a quick Play streams while it renders: its job id -> the file the encoder writes, and how many pages are reading it (when the last one leaves, the job stops)
  const streams = new Map<string, Stream>();
  /** a quick Play nobody reads (its page moved on before it opened the stream, or closed it) is cancelled after this long */
  const unread = (id: string, s: Stream, ms: number) => {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { if (s.readers === 0 && runner.get(id)?.record.status === "running") runner.cancel(id, "nobody is watching this Play"); }, ms);
    s.timer.unref?.();
  };
  /** cancel the quick Plays every reader left (after a Stop), but keep */
  const dropLeft = (keep?: string) => { for (const [id, s] of streams) if (s.left && s.readers === 0 && id !== keep) runner.cancel(id, "another Play or a new revision replaced this one"); };

  /** A draft of [start,end) into previews/ui/ for the viewer, named by the saved timeline it draws (the name and the pictures are of the same snapshot). */
  function start(body: Dict) {
    let start = Number(body.start ?? 0), end = body.end === undefined ? undefined : Number(body.end);
    const saved = p.load();
    const snapshot = structuredClone(saved); // the render draws this one: its name and its pictures are of the same revision whatever commits meanwhile
    const tl = resolveTimeline(saved), fps = tl.settings.fps, duration = totalDuration(tl);
    if (!Number.isFinite(start) || start < 0 || (end !== undefined && (!Number.isFinite(end) || end <= start)))
      throw new EditError("play range must have a finite non-negative start and an end after start", "bad_value");
    const first = Math.round(start * fps), last = Math.round(Math.min(end ?? duration, duration) * fps);
    if (last <= first) throw new EditError("play range contains no frames", "empty", "choose a range of at least one frame inside the timeline");
    start = first / fps; end = last / fps;
    const out = join(cacheDir, playName(p, saved, first, last, body.quick === true));
    dropLeft(playing.get(out)?.id); // a Play of another range or revision: the one every reader left is not kept running beside it
    if (existsSync(out)) {
      const now = new Date(); utimesSync(out, now, now);
      const job = runner.recordDone("play", { result: { output: out }, url: fileUrl(out) });
      broadcast("job", job);
      return job;
    }
    const live = playing.get(out);
    if (live && !runner.get(live.id)?.ctl.signal.aborted) { // same range already rendering: share that job (joined: not the caller's own), unless it is being cancelled
      const s = streams.get(live.id);
      if (s && s.readers === 0) { s.left = false; unread(live.id, s, PLAY_UNOPENED_MS); } // asked again after its readers left: the page that asked has as long to open it as a new one
      return { ...live, joined: true };
    }
    // api.render writes to a .part-<pid>- file and renames to `out` only when complete, so the cache check above never serves a half-written file
    let at = 0;
    const quick = body.quick === true, stream: Stream = { readers: 0 };
    const managed = runner.start({
      kind: "play",
      run: (progress, signal) => api.render(p.root, {
        out, start, end, timeline: snapshot, draft: true, sheet: false, workers: 1, signal,
        ...(quick ? { scale: 0.25, preview: true, onPart: (f: string) => { stream.part = f; } } : {}),
        progress,
      }),
      onProgress: (j) => { const now = Date.now(); if (now - at > 200) { at = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output ?? out); broadcast("job", j); },
      onError: (j) => broadcast("job", j),
      onFinally: (j) => { if (playing.get(out) === j) playing.delete(out); clearTimeout(stream.timer); streams.delete(j.id); },
    });
    if (quick) { streams.set(managed.record.id, stream); managed.record.stream = "/api/play/" + managed.record.id; unread(managed.record.id, stream, PLAY_UNOPENED_MS); }
    playing.set(out, managed.record);
    return managed.record;
  }

  /** A quick Play's video while it is rendered: the fragmented MP4 as the encoder writes it, then the rest once the job is done (the committed file is
   *  the same one, renamed, so the open handle reads on). A failed or cancelled job ends the response early. A finished job is its file. When the last
   *  page reading a running job goes away (a Stop, a seek, a closed tab) and none comes back within PLAY_LEFT_MS, the job is cancelled; a Play asked
   *  again for the same range and revision within it joins the job and reads it from its start. */
  async function stream(req: IncomingMessage, res: ServerResponse, id: string) {
    const m = runner.get(id), s = streams.get(id);
    if (!m || m.record.kind !== "play") throw new EditError("no such play job", "not_found");
    if (!s) { // over: its file, or its error
      if (m.record.status !== "done") throw new EditError(`the play job ${m.record.status}`, "not_found");
      return sendFile(req, res, (m.record.result as Dict).output);
    }
    s.readers++; s.left = false;
    const gone = new AbortController();
    res.once("close", () => {
      gone.abort();
      if (--s.readers === 0) { s.left = true; unread(id, s, PLAY_LEFT_MS); }
    });
    // each wait removes its abort listener when it ends: a long read polls every 40 ms and holds none per poll
    const wait = () => new Promise<void>((ok) => { const end = () => { clearTimeout(t); gone.signal.removeEventListener("abort", end); ok(); }, t = setTimeout(end, 40); gone.signal.addEventListener("abort", end, { once: true }); });
    // the part file, once it exists. A job that finished first (its part renamed to the cached file, even between the check and the open) serves that file: the same bytes
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    while (!fh) {
      if (gone.signal.aborted) return void res.destroy();
      if (m.record.status === "done") return sendFile(req, res, (m.record.result as Dict).output);
      if (m.record.status !== "running") return void res.destroy();
      if (s.part) fh = await open(s.part, "r").catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
      if (!fh) await wait();
    }
    try {
      res.writeHead(200, { "content-type": "video/mp4", "cache-control": "no-store", "content-security-policy": "sandbox; frame-ancestors 'none'" });
      const buf = Buffer.alloc(1 << 18);
      for (let pos = 0; !gone.signal.aborted;) {
        const over = m.record.status !== "running"; // read before the bytes: every byte written before the job ended is read below
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        // a full socket: wait for it to drain, or for the page to go (gone: also when it went before this wait began, so the handle is always closed below)
        if (bytesRead > 0) { pos += bytesRead; if (!res.write(buf.subarray(0, bytesRead)) && !gone.signal.aborted) await new Promise<void>((ok) => { const go = () => { res.off("drain", go); gone.signal.removeEventListener("abort", go); ok(); }; res.on("drain", go); gone.signal.addEventListener("abort", go); }); continue; }
        if (over) { if (m.record.status === "done") res.end(); else res.destroy(); return; }
        await wait();
      }
    } finally { await fh.close(); }
  }

  return { start, stream, dropLeft };
}
