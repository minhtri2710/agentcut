// `prepare`: compute the derived assets the timeline needs (remove_background mattes, separate_audio stems, auto_reframe / track_to / pin_to analyses)
// outside apply_ops, then re-apply the pending vision requests so their keyframes land. Preview/render fail fast with
// not_prepared until this ran (ops-vision attachPrepared). Results are cached per file hash + params (vision.ts).
import type { References } from "./cache.ts";
import { fileStamp } from "./file-stamp.ts";
import { type Clip, allClips, type Dict, EditError, type Timeline } from "./model.ts";
import { withHashes } from "./file-hash.ts";
import { applyOps, applyPendingOps } from "./ops.ts";
import { collectAnalyses, mattesFor, smoothsFor, stemsFor } from "./ops-vision.ts";
import { type Project, requireRevision } from "./project.ts";
import * as V from "./vision.ts";

// pending vision ops in dependency order, one list a level (track_to and pin_to map what they are given through the target's reframed focus)
const ORDER = [["auto_reframe"], ["track_to", "pin_to"]];
const pendingOps = (tl: Timeline) => ORDER.flat().flatMap((op) =>
  [...allClips(tl.tracks)].filter((c: Clip) => c.pending?.[op]).map((c) => ({ ...c.pending[op], op, id: c.id })));

/** Derived assets the timeline still lacks (jobs), every one it uses, cached or not (used), plus the pending ops (re-run here so their validation runs on the current edit). */
export function missingFor(p: Project, tl: Timeline) {
  p.requireValid(tl); // the asset record and the clip values are checked before any job is built
  return jobsFor(p, tl);
}

function jobsFor(p: Project, tl: Timeline) {
  const ops = pendingOps(tl);
  const [, analyses] = collectAnalyses(() => {
    try { return applyPendingOps(p, tl, ops); }
    catch (e) {
      if (!(e instanceof EditError)) throw e;
      const i = Number(/^ops\[(\d+)\]/.exec(e.path ?? "")?.[1]), q = ops[i];
      if (q) { e.message = `pending ${q.op} on '${q.id}' no longer applies: ${e.message}`; e.hint = `${e.hint ? e.hint + "; " : ""}fix the clip, or drop the request with update_clip id=${q.id} set={pending:null} and re-run ${q.op}`; }
      throw e;
    }
  });
  const at = p.absolutized(tl), seen = new Set<string>();
  const used = [...[...mattesFor(at, p.root), ...stemsFor(at, p.root), ...smoothsFor(at, p.root)].map((m) => m.job), ...analyses].filter((d) => !seen.has(d.file) && seen.add(d.file));
  return { ops, jobs: used.filter((d) => !V.isReady(d)), used };
}

/** The generated files the current timeline uses (cache.ts "referenced"): mattes, stems and the analyses of pending vision requests, cached or not.
 *  None from the requests when one no longer applies (prepare reports that); an unreadable project fails as its load does.
 *  Their names come from the media's content, so a request on a file that cannot be stat'ed names nothing: it is set aside and its kind is unknown. */
export function referencedFiles(p: Project): References {
  const tl = structuredClone(p.load()), clips: Clip[] = [...allClips(tl.tracks)];
  const missing = new Map(Object.entries(p.absolutized(tl).assets).flatMap(([id, a]) => (a.path && fileStamp(a.path) === null ? [[id, a.path] as const] : [])));
  const away = new Set(clips.filter((c) => c.asset && missing.has(c.asset)).map((c) => c.id)), unknown = new Set<V.Kind>();
  for (const c of clips) {
    if (away.has(c.id) && c.enabled !== false) {
      if (c.remove_background) { unknown.add("matte"); delete c.remove_background; }
      if (c.smooth_slow_motion) { unknown.add("smooth"); delete c.smooth_slow_motion; }
      if (c.stem) { unknown.add("stems"); delete c.stem; }
    }
    if (c.pending?.auto_reframe && away.has(c.id)) { unknown.add("subject"); delete c.pending.auto_reframe; }
    const track = c.pending?.track_to;
    if (track && away.has(track.target)) { unknown.add(track.box === undefined ? "subject" : "track"); delete c.pending!.track_to; }
    const pin = c.pending?.pin_to;
    if (pin && away.has(pin.target)) { unknown.add("surface"); delete c.pending!.pin_to; }
  }
  const files = (ds: V.Derived[]) => new Set(ds.flatMap(V.outputFiles)), gone = [...new Set(missing.values())];
  try {
    p.requireValid(tl, false);
    return { files: files(jobsFor(p, tl).used), unknown, missing: gone };
  }
  catch (e) {
    if (!(e instanceof EditError)) throw e;
    const at = p.absolutized(tl);
    return { files: files([...mattesFor(at, p.root), ...stemsFor(at, p.root), ...smoothsFor(at, p.root)].map((m) => m.job)), unknown, missing: gone };
  }
}

/** Byte progress of a model download inside a prepare: the model's name, the bytes stored so far, and the pin's size. */
export interface DownloadProgress { model: string; bytes: number; total_bytes: number }

// one computation per cache file per process, however many prepare calls ask for it
const inflight = new Map<string, Promise<{ cached: boolean }>>();
// (the first caller's abort signal governs a shared computation: the only abort is the server stopping, which stops every job)
// (a second caller gets no frame and no byte progress: only the first caller's callbacks are wired to the shared computation)
function computeOnce(d: V.Derived, onFrames: (n: number) => void, signal?: AbortSignal, allowDownload?: boolean, onBytes?: (model: string, bytes: number, totalBytes: number) => void) {
  let job = inflight.get(d.file);
  if (!job) { job = V.compute(d, onFrames, signal, allowDownload, onBytes).finally(() => inflight.delete(d.file)); inflight.set(d.file, job); }
  return job;
}

/** The one gate for model downloads (matte models and the face model): before any job runs, a model that is not in <user cache>/models needs `allow_download`:
 *  true, or the list of models the person agreed to (the UI's dialog); one missing model outside the list refuses them all, so a new consent names each */
async function requireModels(jobs: V.Derived[], allowed: boolean | readonly string[] = false, signal?: AbortSignal) {
  V.requireVoiceMachine(jobs); // before any download: a machine that cannot run a model fetches nothing for it
  if (allowed === true) return;
  const need = await V.downloadsFor(jobs, signal);
  if (need.some((n) => allowed === false || !allowed.includes(n.model))) throw V.modelNotCached(need);
}

/** author: who the pending requests are applied for; the history entry records it (api.prepare checks it before anything runs, Project.save again). */
export async function prepare(p: Project, o: { progress?: (done: number, total: number, download?: DownloadProgress) => void; signal?: AbortSignal; allowDownload?: boolean | readonly string[]; author?: string } = {}) {
  p.signal = o.signal;
  const computed: Dict[] = [];
  let applied: Dict[] = [], revision = p.load().revision, dropped = 0;
  // a round computes what is missing now; a pending track_to on a pending reframe only shows its job in the next round
  for (let round = 0; ; round++) {
    o.signal?.throwIfAborted();
    const { tl, ops, jobs } = await withHashes(() => { const tl = p.load(); return { tl, ...missingFor(p, tl) }; }, o.signal);
    if (!jobs.length) {
      if (ops.length) {
        const [next, results] = (await applyOps(p, tl, ops));
        if ([...allClips(next.tracks)].some((c) => c.pending))
          throw new EditError("prepare could not resolve every pending vision request", "vision_failed", "inspect clip.pending in the full project info; remove a stale request with update_clip set={pending:null}");
        try { ({ revision, dropped } = await p.save(next, "prepare", o.author, undefined, o.signal)); }
        catch (e) { if (e instanceof EditError && e.code === "conflict" && round < 5) continue; throw e; }
        applied = results;
      }
      return { revision, computed, applied, ready: true, dropped };
    }
    if (round > ORDER.length) {
      // the timeline moved since prepare started: edits kept adding requests, not a bug
      if (tl.revision !== revision) throw new EditError(`the project kept changing while prepare ran (revision ${revision} -> ${tl.revision}); it did not finish`, "conflict", "run prepare again", undefined, { revision: tl.revision });
      throw new EditError("prepare made no progress", "internal", "this is an AgentCut bug; please report_feedback(kind='bug')");
    }
    V.requireUv(jobs); // every job here must run, so uv comes before the model gate, as in compute
    await requireModels(jobs, o.allowDownload, o.signal);
    const total = jobs.reduce((n, d) => n + d.frames, 0);
    let base = 0;
    for (const d of jobs) {
      const t0 = performance.now();
      const r = await computeOnce(d, (n) => o.progress?.(base + Math.min(n, d.frames), total), o.signal, !!o.allowDownload, // past the gate: what it downloads was agreed to
        (model, bytes, total_bytes) => o.progress?.(base, total, { model, bytes, total_bytes }));
      base += d.frames;
      o.progress?.(base, total);
      computed.push({ kind: d.kind, source: d.job.path, file: d.file, cached: r.cached, seconds: +((performance.now() - t0) / 1000).toFixed(2) });
    }
  }
}

/** Follow a surface and save once (the page's Follow): compute what this pin_to needs, then apply it. Nothing is saved before that, so a cancel or a
 *  refusal leaves no pending request, and one undo takes the whole change back. Nothing followed: nothing is saved. revision: the one the corners were
 *  given on; a project changed since, also while the surface was followed, is a conflict (what was computed stays cached). */
export async function follow(p: Project, request: Dict, o: { progress?: (done: number, total: number) => void; signal?: AbortSignal; allowDownload?: readonly string[]; author?: string; revision: number | undefined }) {
  requireRevision(o.revision);
  p.signal = o.signal;
  for (let computed = false; ; computed = true) {
    o.signal?.throwIfAborted();
    const { tl, result, jobs } = await withHashes(() => {
      const tl = p.load();
      p.checkRevision(o.revision!, tl.revision);
      p.requireValid(tl);
      const [[, results], jobs] = collectAnalyses(() => applyPendingOps(p, tl, [request]));
      return { tl, result: results[0], jobs };
    }, o.signal);
    if (result.waiting_for) throw new EditError("the video's reframe is not prepared yet", "not_prepared", "run prepare first");
    if (!result.pending) {
      if (!result.keyframes && !result.followed.length) return { ...result, revision: tl.revision };
      const [next, results] = await applyOps(p, tl, [request]);
      return { ...results[0], ...(await p.save(next, `pin_to ${request.id}`, o.author, undefined, o.signal)) };
    }
    if (computed) throw new EditError("the surface was followed but its result is gone from the cache", "conflict", "follow again");
    V.requireUv(jobs);
    for (const d of jobs) {
      const need = await V.packagesNeeded(d, o.signal);
      if (need.some((n) => !o.allowDownload?.includes(n.model))) throw V.modelNotCached(need);
      await computeOnce(d, (n) => o.progress?.(Math.min(n, d.frames), d.frames), o.signal, need.length > 0);
    }
  }
}

/** What prepare would do, without computing anything. */
export async function prepareStatus(p: Project, signal?: AbortSignal) {
  const { ops, jobs } = await withHashes(() => missingFor(p, p.load()), signal);
  const why = V.voiceRefusal();
  const missing = jobs.map((d) => ({ kind: d.kind, source: d.job.path, frames: d.frames,
    ...(d.job.engine === "roformer" ? { model: d.job.engine, estimate: V.voiceEstimate(d.seconds!), ...(why ? { refused: why, hint: V.USE_SPLEETER } : {}) } : {}) }));
  return { ready: !jobs.length && !ops.length, models_to_download: await V.downloadsFor(jobs, signal), missing, pending: ops.map((o) => `${o.op} ${o.id}`) };
}
