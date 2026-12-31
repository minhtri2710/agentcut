// Where a screen recording is worth zooming in: typing, a menu or a dialog that opens, a control that changes. Read from small grey frames:
// a change counts when it stays, is larger than a mouse pointer, is not the whole page, and is not something that never stops (video, spinner, clock).
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { fileStamp } from "./file-stamp.ts";
import { EditError } from "./model.ts";
import { run } from "./proc.ts";
import { writeFile } from "./safe-write.ts";
import { cacheDir } from "./vision.ts";

export const FPS = 5;
/** the longer side of the frames read */
const SIDE = 192;
/** grey levels two frames differ by at a pixel that changed */
const DIFF = 14;
const MAX_SECONDS = 1800;
/** part of an event's cache key: raise it when the detector changes */
const VERSION = 1;

export type Kind = "typing" | "opened" | "changed";
/** something that happened in the source: seconds of the file, and the part of the whole frame it changed ([x, y, w, h] fractions) */
export interface Event { t0: number; t1: number; box: [number, number, number, number]; kind: Kind; confidence: number }

export function frameSize(width: number, height: number): [number, number] {
  const s = SIDE / Math.max(width, height);
  return [Math.max(8, Math.round(width * s)), Math.max(8, Math.round(height * s))];
}

interface Box { x0: number; y0: number; x1: number; y1: number; n: number }

/** the connected parts of a mask, pixels up to `reach` apart counted as one */
function parts(mask: Uint8Array, w: number, h: number, reach: number): Box[] {
  const seen = new Uint8Array(mask.length), out: Box[] = [], stack: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    const b: Box = { x0: w, y0: h, x1: 0, y1: 0, n: 0 };
    seen[i] = 1; stack.push(i);
    while (stack.length) {
      const p = stack.pop()!, x = p % w, y = (p - x) / w;
      b.n++; b.x0 = Math.min(b.x0, x); b.y0 = Math.min(b.y0, y); b.x1 = Math.max(b.x1, x + 1); b.y1 = Math.max(b.y1, y + 1);
      for (let v = Math.max(0, y - reach); v <= Math.min(h - 1, y + reach); v++) for (let u = Math.max(0, x - reach); u <= Math.min(w - 1, x + reach); u++) {
        const q = v * w + u;
        if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
      }
    }
    out.push(b);
  }
  return out;
}

const join2 = (a: Box, b: Box): Box => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), n: a.n + b.n });
const gap = (a: Box, b: Box) => Math.max(0, a.x0 - b.x1, b.x0 - a.x1, a.y0 - b.y1, b.y0 - a.y1);
const sizeOf = (b: Box) => (b.x1 - b.x0) * (b.y1 - b.y0);

/** pixels of box b that differ between two frames, and the mask of them over the whole frame */
function differ(a: Uint8Array, b: Uint8Array, box: Box, w: number, out?: Uint8Array): number {
  let n = 0;
  for (let y = box.y0; y < box.y1; y++) for (let x = box.x0; x < box.x1; x++) {
    const i = y * w + x;
    if (Math.abs(a[i] - b[i]) > DIFF) { n++; if (out) out[i] = 1; }
  }
  return n;
}

/** Did the changed part move as a block (scrolling, a dragged window)? Most of what differs is explained by a shift up, down or sideways. */
function shifted(a: Uint8Array, b: Uint8Array, m: Uint8Array, w: number, h: number): boolean {
  let x0 = w, y0 = h, x1 = 0, y1 = 0, n = 0;
  for (let i = 0; i < m.length; i++) if (m[i]) { const x = i % w, y = (i - x) / w; n++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1); }
  // a pointer moving is a shift too, but a small one
  if (n < 0.004 * w * h || y1 - y0 < 0.2 * h) return false;
  for (const [dx, dy] of [[0, 1], [1, 0]]) for (let d = -30; d <= 30; d += 0.25) {
    if (Math.abs(d) < 0.5) continue;
    const step = Math.floor(d), f = d - step;
    let left = 0;
    for (let y = y0; y < y1 && left < 0.45 * n; y++) for (let x = x0; x < x1; x++) {
      const i = y * w + x;
      if (!m[i]) continue;
      // what b shows here came from d away in a, and what a showed here went d the other way in b: something that only appeared explains neither
      const u = x + dx * step, v = y + dy * step, s = x - dx * step, t = y - dy * step;
      if (u < 0 || v < 0 || u + dx >= w || v + dy >= h || s - dx < 0 || t - dy < 0 || s >= w || t >= h) { left++; continue; }
      const j = v * w + u, k = t * w + s;
      const own = 0.6 * Math.abs(a[i] - b[i]);
      if (Math.abs(a[j] * (1 - f) + a[j + dy * w + dx] * f - b[i]) > own || Math.abs(b[k] * (1 - f) + b[k - dy * w - dx] * f - a[i]) > own) left++;
    }
    if (left < 0.45 * n) return true;
  }
  return false;
}

/** Cells that go on changing: in 5 of the 9 seconds around a second (of all of them near the ends), as video, a spinner or a running clock does. */
function restless(changes: Uint8Array[], w: number, h: number): (second: number) => Uint8Array {
  const CELL = 4, cw = Math.ceil(w / CELL), ch = Math.ceil(h / CELL), seconds = Math.ceil((changes.length + 1) / FPS);
  const bins = Array.from({ length: seconds }, () => new Uint8Array(cw * ch));
  changes.forEach((m, k) => {
    const bin = bins[Math.floor((k + 1) / FPS)];
    for (let i = 0; i < m.length; i++) if (m[i]) bin[Math.floor(i / w / CELL) * cw + Math.floor((i % w) / CELL)] = 1;
  });
  const made = new Map<number, Uint8Array>();
  return (second) => {
    let mask = made.get(second);
    if (mask) return mask;
    const from = Math.max(0, Math.min(second - 4, seconds - 9)), to = Math.min(seconds, from + 9), need = Math.max(5, Math.ceil((to - from) * 0.55));
    const hot = new Uint8Array(cw * ch);
    for (let i = 0; i < hot.length; i++) { let n = 0; for (let s = from; s < to; s++) n += bins[s][i]; if (n >= need) hot[i] = 1; }
    // a video in a window changes here and there inside one rectangle: all of the rectangle is left alone
    for (const b of parts(hot, cw, ch, 2)) for (let y = b.y0; y < b.y1; y++) hot.fill(1, y * cw + b.x0, y * cw + b.x1);
    mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
      let is = 0;
      for (let v = Math.max(0, cy - 1); v <= Math.min(ch - 1, cy + 1) && !is; v++) for (let u = Math.max(0, cx - 1); u <= Math.min(cw - 1, cx + 1); u++) if (hot[v * cw + u]) { is = 1; break; }
      mask[y * w + x] = is;
    }
    made.set(second, mask);
    return mask;
  };
}

/** The events of grey frames w x h taken FPS a second from `from` seconds. */
export function detect(frames: Uint8Array[], w: number, h: number, from = 0): Event[] {
  const N = w * h, changes: Uint8Array[] = [], page: boolean[] = [];
  const whole: Box = { x0: 0, y0: 0, x1: w, y1: h, n: 0 };
  for (let i = 1; i < frames.length; i++) {
    const m = new Uint8Array(N), n = differ(frames[i - 1], frames[i], whole, w, m);
    // the page itself changed (scroll, another page or window): much of it, or bits all over it
    const blocks = new Set<number>();
    for (let p = 0; p < N; p++) if (m[p]) blocks.add(Math.floor(p / w / 16) * 100 + Math.floor((p % w) / 16));
    page.push(n > 0.12 * N || blocks.size > 0.3 * Math.ceil(w / 16) * Math.ceil(h / 16) || shifted(frames[i - 1], frames[i], m, w, h));
    changes.push(m);
  }
  const still = restless(changes, w, h);
  // k is a change between frames k and k+1
  interface Cluster { box: Box; first: number; last: number; steps: { k: number; box: Box }[] }
  const open: Cluster[] = [], done: Cluster[] = [];
  changes.forEach((m, k) => {
    for (let i = open.length - 1; i >= 0; i--) if (k - open[i].last > 1.6 * FPS || page[k]) done.push(...open.splice(i, 1));
    if (page[k]) return;
    const hot = still(Math.floor((k + 1) / FPS)), live = m.map((v, i) => (v && !hot[i] ? 1 : 0));
    for (const b of parts(live, w, h, 3)) {
      let c = open.find((c) => gap(c.box, b) <= 6 && sizeOf(join2(c.box, b)) <= 0.3 * N);
      if (!c) open.push(c = { box: b, first: k, last: k, steps: [] });
      c.box = join2(c.box, b); c.last = k; c.steps.push({ k, box: b });
    }
  });
  done.push(...open);
  const events: (Event & { before: Uint8Array; rect: Box })[] = [];
  for (const c of done.sort((a, b) => a.first - b.first)) {
    // what is there once it has settled, against what was there before
    let end = c.last + 1;
    while (end < Math.min(frames.length - 1, c.last + 1 + Math.ceil(0.6 * FPS)) && !page[end]) end++;
    const before = frames[c.first], mask = new Uint8Array(N), hot = still(Math.floor((c.last + 1) / FPS));
    differ(before, frames[end], c.box, w, mask);
    for (let i = 0; i < N; i++) if (hot[i]) mask[i] = 0;
    // a mouse pointer that moved leaves two small marks: nothing this small counts
    const kept = parts(mask, w, h, 3).filter((b) => b.x1 - b.x0 > 6 || b.y1 - b.y0 > 6);
    if (!kept.length) continue;
    const rect = kept.reduce(join2);
    if (rect.n < 10 || sizeOf(rect) > 0.3 * N) continue;
    const touching = c.steps.filter((s) => gap(s.box, rect) === 0), ks = touching.length ? touching.map((s) => s.k) : [c.first];
    const t0 = ks[0], t1 = ks[ks.length - 1];
    // much of it changing again and again is a video or a panel being scrolled
    let churn = 0;
    for (let k = t0; k <= t1; k++) if (differ(frames[k], frames[k + 1], rect, w) > 0.2 * sizeOf(rect)) churn++;
    if (churn >= 4) continue;
    // back to what an earlier event started from: a menu closing, a dialog dismissed
    if (events.some((e) => gap(e.rect, rect) === 0 && sizeOf(rect) <= 1.5 * sizeOf(e.rect) && differ(e.before, frames[end], rect, w) < 0.15 * differ(before, frames[end], rect, w))) continue;
    const perStep = new Map<number, number>();
    for (const s of touching) perStep.set(s.k, (perStep.get(s.k) ?? 0) + s.box.n);
    const total = [...perStep.values()].reduce((a, b) => a + b, 0), most = Math.max(0, ...perStep.values());
    const wide = rect.x1 - rect.x0 > 2 * (rect.y1 - rect.y0);
    const kind: Kind = perStep.size >= 3 && wide && most < 0.6 * total ? "typing" : most >= 0.6 * total && sizeOf(rect) >= 0.01 * N ? "opened" : "changed";
    const confidence = kind === "typing" ? Math.min(0.9, 0.6 + 0.05 * perStep.size) : kind === "opened" ? Math.min(0.9, 0.55 + rect.n / (0.02 * N) * 0.2) : Math.min(0.7, 0.35 + rect.n / 200);
    events.push({ t0: from + (t0 + 1) / FPS, t1: from + (t1 + 1) / FPS, box: [rect.x0 / w, rect.y0 / h, (rect.x1 - rect.x0) / w, (rect.y1 - rect.y0) / h], kind, confidence: +confidence.toFixed(2), before, rect });
  }
  return events.map(({ before: _b, rect: _r, ...e }) => e);
}

/** The events of seconds from..to of a video, kept in the project's cache. */
export async function screenEvents(root: string, path: string, width: number, height: number, from: number, to: number, signal?: AbortSignal): Promise<{ events: Event[]; cached: boolean }> {
  if (to - from > MAX_SECONDS) throw new EditError(`${Math.round(to - from)} s is too long to read at once`, "unsupported", `split the clip into pieces of at most ${MAX_SECONDS / 60} minutes`);
  const stamp = fileStamp(path);
  if (stamp === null) throw new EditError(`no media file at ${path}`, "not_found", "relink_asset, then suggest again");
  const key = createHash("sha256").update(JSON.stringify([VERSION, path, stamp, from, to])).digest("hex").slice(0, 24), file = join(cacheDir(root), `screen-${key}.json`);
  try {
    if (lstatSync(file).isFile()) { const saved = JSON.parse(readFileSync(file, "utf8")); if (saved.key === key && Array.isArray(saved.events)) return { events: saved.events, cached: true }; }
  } catch (e) { if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const [w, h] = frameSize(width, height);
  const r = await run("ffmpeg", ["-v", "error", "-nostdin", "-ss", String(from), "-t", String(to - from), ...inp(path), ...VIDEO_MAP, "-an",
    "-vf", `fps=${FPS},scale=${w}:${h}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1"], { signal, binary: true, maxBuffer: 1 << 29 });
  if (r.status !== 0) throw new EditError(`cannot read frames of ${path}: ${r.stderr.slice(-300)}`, "decode_failed", "check that the file contains decodable video");
  const size = w * h, frames = Array.from({ length: Math.floor(r.stdout.length / size) }, (_, i) => r.stdout.subarray(i * size, (i + 1) * size));
  const events = detect(frames, w, h, from);
  try { writeFile(file, JSON.stringify({ key, events }), root); }
  catch (e: any) { if (!(e instanceof EditError && ["not_writable", "unsafe_path", "unsupported_fs"].includes(e.code))) throw e; }
  return { events, cached: false };
}
