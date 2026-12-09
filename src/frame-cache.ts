// Cached Renderer pool for interactive frame scrubbing (UI /api/frame reuse=true): serializes requests per (project, scale),
// evicts on timeline or asset stat change, caps active Renderers at 2, and closes idle ones after 30 s.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { frameTime } from "./layout.ts";
import type * as M from "./model.ts";
import type { Project } from "./project.ts";
import type { Renderer } from "./render.ts";

export interface FrameResult { t: number; revision: number; data: Buffer }
export interface FrameReuseOpts {
  p: Project;
  tl: M.Timeline;
  scale: number;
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
  r: Renderer;
  queue: Promise<unknown>;
  timer?: ReturnType<typeof setTimeout>;
  root: string;
  failed: boolean;
}

const frameCache = new Map<string, FrameCacheEntry>();
const closingFrames = new Map<FrameCacheEntry, Promise<void>>();
const FRAME_CACHE_IDLE_MS = 30_000;

function frameAssetStats(value: unknown): string {
  const paths = new Set<string>();
  const walk = (x: unknown) => {
    if (typeof x === "string") { if (isAbsolute(x)) paths.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(value);
  return [...paths].sort().map((path) => {
    try {
      const st = statSync(path, { throwIfNoEntry: false });
      return `${path}|${st ? `${st.mtimeMs}|${st.size}` : "missing"}`;
    } catch (e) {
      return `${path}|error:${(e as NodeJS.ErrnoException).code ?? "?"}`;
    }
  }).join("\n");
}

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
  const { p, tl, scale, guides, format, drawable, renderMod } = o;
  const rawAssetStats = frameAssetStats(p.absolutized(tl));
  const validFp = `${JSON.stringify(tl)}\n${rawAssetStats}`;
  const key = `${p.root}|${scale}`;
  const candidate = frameCache.get(key);
  if (!candidate || candidate.validFp !== validFp) {
    p.requireValid(tl);
    if (candidate) candidate.validFp = validFp;
  }
  const tt = frameTime(tl, o.t, "t");
  const { Renderer, encodeStill } = await renderMod();
  o.signal?.throwIfAborted();
  const dt = drawable(p, tl);
  const fp = `${JSON.stringify(dt)}\n${frameAssetStats(dt)}`;
  let entry = frameCache.get(key);
  if (entry && entry.fp !== fp) {
    retireFrameEntry(key, entry);
    entry = undefined;
  }
  if (!entry) {
    const r = new Renderer(dt, p.root, scale);
    entry = { fp, validFp, r, queue: Promise.resolve(), root: p.root, failed: false };
    if (frameCache.size >= 2) {
      const oldest = frameCache.keys().next().value!;
      retireFrameEntry(oldest, frameCache.get(oldest)!);
    }
    frameCache.set(key, entry);
  } else {
    entry.validFp = validFp;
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
      const canvas = await cur.r.frame(tt, guides);
      for (const L of cur.r.layers) if (tt < L.start - 1 || tt > L.end + 1) L.close();
      return { t: tt, revision: tl.revision, data: o.signal?.aborted ? Buffer.alloc(0) : encodeStill(canvas, format) };
    } catch (e) {
      if (!cur.failed) {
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

export async function closeFrameCache(root?: string): Promise<void> {
  const closing = [...closingFrames].filter(([entry]) => root === undefined || entry.root === root).map(([, promise]) => promise);
  for (const [key, entry] of frameCache) {
    if (root !== undefined && entry.root !== root) continue;
    frameCache.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    closing.push(closeFrameEntry(entry));
  }
  await Promise.all(closing);
}

export const frameCacheSize = (root?: string) => [...frameCache.values()].filter((entry) => root === undefined || entry.root === root).length;
export const frameCacheVideoLayers = (root?: string) => [...frameCache.values()].filter((entry) => root === undefined || entry.root === root)
  .flatMap(({ r }) => r.layers.filter((L) => L.type === "video").map((L) => ({ start: L.start, end: L.end, open: !!L.src })));
