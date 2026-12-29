// Cached Renderers for interactive frame scrubbing (UI /api/frame reuse=true). Each project owns its own: one exact (a new viewer scale replaces it) and one per
// light scale, LIGHT_KEPT of them (a drag switches between two: src/ui/frame.ts). Nothing another project or a thumbnail asks for closes them. Requests are serialized
// per Renderer; an aborted one stops its decoder reads and leaves the Renderer in place. A Renderer is replaced on a timeline change or a changed file (file-stamp.ts)
// and closed after 30 s idle.
import { NeedsHash, withHashes } from "./file-hash.ts";
import { fileStamps, timelineStamps } from "./file-stamp.ts";
import { frameStore, stillStore } from "./frame-store.ts";
import { clearReadCost } from "./media.ts";
import { frameTime, resolve, totalDuration } from "./layout.ts";
import { allClips, clone } from "./schema.ts";

/** the prepared outputs (`_matte`, `_smooth`, `_stem`) a drawable timeline adds to the files its saved timeline names */
export const preparedFiles = (dt: M.Timeline) => [...allClips(dt.tracks)].flatMap((c) => [c._matte?.path, c._smooth?.path, c._stem].filter((x): x is string => typeof x === "string"));
/** What a picture of a drawable timeline says when smooth_slow_motion is on and its frames are not prepared (ops-vision linkSmooth marks those
 *  clips \`_smooth: null\`); nothing otherwise. */
export function unsmoothed(dt: M.Timeline): { smooth_missing?: string[] } {
  const ids = [...allClips(dt.tracks)].filter((c) => c._smooth === null).map((c) => c.id);
  return ids.length ? { smooth_missing: ids } : {};
}
import type * as M from "./model.ts";
import type { Project } from "./project.ts";
import type { Renderer } from "./render.ts";

export interface FrameResult { t: number; revision: number; data: Buffer; smooth_missing?: string[] }
interface FrameReuseOpts {
  p: Project;
  tl: M.Timeline;
  scale: number;
  /** a drag's picture, not the exact one: drawn by an interactive Renderer, which is cached apart from the exact one */
  light: boolean;
  /** the frame's time, checked against the timeline only once that is known valid (an invalid timeline is reported as such, not as a bad time) */
  t: number | string;
  guides: boolean;
  format: "png" | "jpeg";
  signal?: AbortSignal;
  drawable: (p: Project, tl: M.Timeline) => M.Timeline;
  renderMod: () => Promise<typeof import("./render.ts")>;
}

interface FrameCacheEntry {
  fp: string;
  validFp: string;
  /** the duration of the timeline validFp names */
  T: number;
  r: Renderer;
  queue: Promise<unknown>;
  timer?: ReturnType<typeof setTimeout>;
  root: string;
  light: boolean;
  failed: boolean;
}

const frameCache = new Map<string, FrameCacheEntry>();
const closingFrames = new Map<FrameCacheEntry, Promise<void>>();
const FRAME_CACHE_IDLE_MS = 30_000, LIGHT_KEPT = 2;

function closeFrameEntry(entry: FrameCacheEntry): Promise<void> {
  let closing = closingFrames.get(entry);
  if (!closing) {
    closing = entry.queue.then(() => entry.r.close());
    closingFrames.set(entry, closing);
    void closing.then(() => closingFrames.delete(entry), () => closingFrames.delete(entry));
  }
  return closing;
}

function retireFrameEntry(key: string, entry: FrameCacheEntry) {
  if (frameCache.get(key) === entry) frameCache.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  void closeFrameEntry(entry);
}

function frameCacheTouch(key: string, entry: FrameCacheEntry) {
  frameCache.delete(key);
  frameCache.set(key, entry);
}

function frameCacheIdleClose(key: string, entry: FrameCacheEntry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => retireFrameEntry(key, entry), FRAME_CACHE_IDLE_MS);
  entry.timer.unref();
}

export async function renderCachedFrame(o: FrameReuseOpts, retries = 0): Promise<FrameResult> {
  o.signal?.throwIfAborted();
  const { p, tl, scale, light, guides, format, drawable, renderMod } = o;
  let stamps = timelineStamps(p, tl);
  const validFp = `${JSON.stringify(tl)}\n${stamps}`;
  const key = light ? `${p.root}|light|${scale}` : `${p.root}|exact`;
  const candidate = frameCache.get(key);
  const known = candidate?.validFp === validFp ? candidate.T : undefined;
  if (known === undefined) p.requireValid(tl);
  const T = known ?? totalDuration(resolve(clone(tl)));
  if (candidate) { candidate.validFp = validFp; candidate.T = T; }
  const tt = frameTime(tl, o.t, "t", T);
  const { Renderer, encodeStill } = await renderMod();
  o.signal?.throwIfAborted();
  // no await when its media is hashed already: the request queues in the order it came
  let dt: M.Timeline;
  try { dt = drawable(p, tl); }
  catch (e) {
    if (!(e instanceof NeedsHash)) throw e;
    dt = await withHashes(() => drawable(p, tl), o.signal);
    o.signal?.throwIfAborted();
    stamps = timelineStamps(p, tl); // a file written while it was hashed is drawn by a new Renderer
  }
  // the drawable timeline adds only prepared outputs (mattes, stems) to the files the saved one names: stamped here, the rest is `stamps`
  const fp = `${scale}\n${JSON.stringify(dt)}\n${stamps}\n${fileStamps(preparedFiles(dt))}`;
  let entry = frameCache.get(key);
  if (entry && entry.fp !== fp) {
    retireFrameEntry(key, entry);
    entry = undefined;
  }
  if (!entry) {
    const r = new Renderer(dt, scale, false, light, true);
    entry = { fp, validFp, T, r, queue: Promise.resolve(), root: p.root, light, failed: false };
    if (light) { // the map is in order of use
      const own = [...frameCache].filter(([, e]) => e.light && e.root === p.root);
      for (const [k, e] of own.slice(0, Math.max(0, own.length - LIGHT_KEPT + 1))) retireFrameEntry(k, e);
    }
    frameCache.set(key, entry);
  } else {
    entry.validFp = validFp; entry.T = T;
    frameCacheTouch(key, entry);
  }
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  const cur = entry;
  const work: Promise<FrameResult> = cur.queue.then(async (): Promise<FrameResult> => {
    o.signal?.throwIfAborted();
    if (cur.timer) clearTimeout(cur.timer);
    cur.timer = undefined;
    if (cur.failed) {
      if (retries > 0) throw new Error("cached frame Renderer failed before the queued request could render");
      // the Renderer this request queued on failed: start over from the project as it is now, and answer with that timeline's time and revision
      return renderCachedFrame({ ...o, tl: p.load() }, retries + 1);
    }
    try {
      const canvas = await cur.r.frame(tt, guides, o.signal);
      return { t: tt, revision: tl.revision, data: o.signal?.aborted ? Buffer.alloc(0) : encodeStill(canvas, format), ...unsmoothed(dt) };
    } catch (e) {
      // a request that was cancelled is no failure of the Renderer
      if (!cur.failed && !(o.signal?.aborted && e === o.signal.reason)) {
        cur.failed = true;
        retireFrameEntry(key, cur);
      }
      throw e;
    }
  });
  cur.queue = work.then(() => undefined, () => undefined);
  try {
    const res = await work;
    o.signal?.throwIfAborted();
    return res;
  } finally {
    if (frameCache.get(key) === cur) frameCacheIdleClose(key, cur);
  }
}

/** keepStores: leave the process's decoded frames (another editor in it goes on using them) */
export async function closeFrameCache(root?: string, keepStores = false): Promise<void> {
  const closing = [...closingFrames].filter(([entry]) => root === undefined || entry.root === root).map(([, promise]) => promise);
  for (const [key, entry] of frameCache) {
    if (root !== undefined && entry.root !== root) continue;
    frameCache.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    closing.push(closeFrameEntry(entry));
  }
  await Promise.all(closing);
  if (!keepStores && (root === undefined || frameCache.size === 0)) { frameStore.clear(); stillStore.clear(); clearReadCost(); } // a project's close leaves other projects' frames to the cap
}

export const frameCacheSize = (root?: string) => [...frameCache.values()].filter((entry) => root === undefined || entry.root === root).length;
export const frameCacheVideoLayers = (root?: string) => [...frameCache.values()].filter((entry) => root === undefined || entry.root === root)
  .flatMap(({ r }) => r.layers.filter((L) => L.type === "video").map((L) => ({ start: L.start, end: L.end, open: !!L.src })));
