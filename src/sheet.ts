// Contact sheets use the compositor's resolved layers, not a second interpretation of magnetic or pinned clips.
import { animationDuration, REVEAL_DEFAULTS, transitionProgress } from "./anim.ts";
import { PAGE_POP, WORD_POP } from "./captions.ts";
import { type Clip, TEXTY, type Track, transitionOf } from "./model.ts";
import { turn } from "./proc.ts";
import type { Layer, Renderer } from "./render.ts";
import { transitionSpan } from "./pair.ts";
import { revealCount } from "./text.ts";

type Span = [number, number]; // half open, seconds relative to origin
interface Window { id: string; origin: number; spans: Span[] }
interface Item extends Window { reason: "shot" | "text" | "transition"; shows?: (t: number) => Promise<number | null> } // null hidden, else the overlay alpha (0 without one)
const EPS = 1e-9; // render.ts layerQuery
const contains = ({ origin, spans }: Window, t: number) => spans.some(([a, b]) => a <= t - origin && t - origin < b);
const covers = async (item: Item, t: number) => contains(item, t) && (!item.shows || await item.shows(t) !== null);
const SLICE_MS = 10; // the probes run this long before the loop gets a turn

export const sheetFrameIndex = (t: number, start: number, frames: number, fps: number) =>
  Math.min(frames - 1, Math.max(0, Math.floor((t - start) * fps + 1e-8)));

/** A captions clip can be active for seconds without any page on screen. */
function captionWindows({ c, words, pages, spans: visible }: Layer) {
  const stable: Span[] = [];
  visible.forEach(([a, b], i) => {
    const pg = pages[i];
    if (c.style === "word") {
      pg.forEach((w, j) => stable.push([words[w].start + WORD_POP, j + 1 < pg.length ? words[pg[j + 1]].start : b]));
    } else {
      const ready = c.style === "reveal" ? words[pg.at(-1)!].start : a;
      stable.push([Math.max(a + PAGE_POP, ready), b]);
    }
  });
  return { visible, stable };
}

/** Remove both sides of blends. A free-track partner can continue after the blend. */
function outside(spans: Span[], blends: Span[]): Span[] {
  for (const [a, b] of blends) spans = spans.flatMap(([s, e]): Span[] => [[s, Math.min(e, a)], [Math.max(s, b), e]]).filter(([s, e]) => s < e);
  return spans;
}

/** Explicit samples keep their spacing and repeats. Group in draw order for stable tile reasons. A probe is synchronous (tens of ms at most):
 *  the loop gets a turn between probes, where an abort of `signal` ends the plan. */
export async function sheetCoverage(r: Renderer, limit: number, samples?: number[], range?: { start: number; end: number; frames: number }, signal?: AbortSignal) {
  let since = performance.now();
  /** `probe`, asked once per frame */
  const once = (probe: (t: number) => number | null) => {
    const seen = new Map<number, number | null>();
    return async (t: number) => {
      let a = seen.get(t);
      if (a === undefined) {
        if (performance.now() - since >= SLICE_MS) { await turn(signal); since = performance.now(); }
        seen.set(t, a = probe(t));
      }
      return a;
    };
  };
  const { duration: T, fps } = r, start = range?.start ?? 0, end = range?.end ?? T;
  const frames = range?.frames ?? Math.max(1, Math.round(T * fps));
  const time = (i: number) => start + i / fps;
  const visible = new Map<Clip, Window>(), items: Item[] = [];
  const shots = r.layers.filter((l) => l.start < T && !TEXTY.has(l.type));
  const main = (shots.find((l) => l.track.magnetic) ?? shots[0])?.track;
  const tracks = new Map<Track, Layer[]>();
  for (const layer of r.layers) {
    if (!tracks.has(layer.track)) tracks.set(layer.track, []);
    tracks.get(layer.track)!.push(layer);
  }
  for (const [tr, layers] of tracks) {
    const blends = new Map<Clip, Span[]>();
    for (const layer of layers) {
      const { c: clip, prev, start: a, dur: duration } = layer;
      const spec = transitionOf(clip);
      if (!prev || !spec) continue;
      const length = transitionSpan(spec.duration, duration, prev.dur), b = a + length;
      if (b <= start || a >= end || b <= a) continue;
      for (const c of [prev.c, clip]) {
        if (!blends.has(c)) blends.set(c, []);
        blends.get(c)!.push([a, b]);
      }
      // Audit the same clip-local windows as tiles[].clips, including pauses on either side.
      const shows = (t: number) => {
        const p = transitionProgress(spec.ease, t - a, length);
        if (p < 0.25 || p > 0.75) return null; // near a boundary even nonzero progress can round to a cut
        const from = visible.get(prev.c), to = visible.get(clip);
        if (!from || !to || !contains(from, t) || !contains(to, t)) return null;
        return r.onCanvas(layer, t, prev);
      };
      items.push({ id: clip.id, origin: 0, reason: "transition", spans: [[Math.max(start, a), Math.min(end, b)]], shows: once(shows) });
    }
    for (const layer of layers) {
      const { c, start: s, dur: d } = layer;
      const e = s + d, id = c.id;
      if (e <= start || s >= end) continue;
      // Like Layer.captionFrame, subtract the clip start before comparing a word or page boundary.
      const captions = c.type === "captions" ? captionWindows(layer) : undefined;
      visible.set(c, { id, origin: s, spans: captions ? captions.visible.map(([a, b]) => [a, Math.min(d - EPS, b)]) : [[-EPS, d - EPS]] });
      const text = TEXTY.has(c.type);
      if (!text && tr !== main) continue;
      let a = Math.max(start - s, EPS), b = Math.min(end - s, d - EPS);
      if (text) {
        a = Math.max(a, animationDuration(c, "enter", d));
        b = Math.min(b, d - animationDuration(c, "exit", d) + EPS);
        if (c.reveal) {
          const reveal = { ...REVEAL_DEFAULTS, ...c.reveal };
          a = Math.max(a, reveal.duration + (revealCount(c.text, reveal.unit, c.uppercase) - 1) * reveal.stagger);
        }
      }
      const spans: Span[] = captions ? captions.stable.map(([l, h]) => [Math.max(a, l), Math.min(b, h)]) : [[a, b]];
      items.push({ id, origin: s, reason: text ? "text" : "shot", spans: outside(spans, (blends.get(c) ?? []).map(([l, h]) => [l - s, h - s])), ...(text ? { shows: once((t) => r.onCanvas(layer, t)) } : {}) });
    }
  }

  // Find a real frame, not a rounded millisecond on the wrong side of a cut. Prefer the widest interval with a frame that shows the item.
  async function middle({ origin, spans, shows }: Item) {
    let best = -1, width = -1;
    for (const [a, b] of spans) {
      let first = Math.max(0, Math.floor((origin + a - start) * fps)), last = Math.min(frames - 1, Math.ceil((origin + b - start) * fps));
      while (first <= last && time(first) - origin < a) first++;
      while (last >= first && time(last) - origin >= b) last--;
      if (last >= first && last - first > width) {
        const mid = (origin + (a + b) / 2 - start) * fps;
        if (shows) {
          // Try frames nearest the midpoint first, later on a tie. Under an overlay the thinnest one wins, the nearer on a tie.
          let right = Math.ceil(mid), left = right - 1, pick = -1, thin = Infinity;
          while (left >= first || right <= last) {
            const i = left < first || (right <= last && right - mid <= mid - left) ? right++ : left--;
            const a = await shows(time(i));
            if (a !== null && a < thin - 1e-9) { pick = i; thin = a; if (!a) break; }
          }
          if (pick >= 0) { best = pick; width = last - first; }
        } else { best = Math.max(first, Math.min(last, Math.round(mid))); width = last - first; }
      }
    }
    return best;
  }
  let times = range ? samples?.map((t) => time(sheetFrameIndex(t, start, frames, fps))) : samples;
  if (!times) {
    // Aim for the midpoint, but audit the actual blend span, including off-grid explicit samples.
    const picks = new Set([0]);
    for (const item of items) if (item.reason !== "text") {
      const i = await middle(item);
      if (i >= 0) picks.add(i);
    }
    const base = [...picks].sort((a, b) => a - b).map(time);
    const shared = async (item: Item) => {
      for (const [a, b] of item.spans) {
        let l = 0, h = base.length;
        while (l < h) { const m = (l + h) >>> 1; if (base[m] - item.origin < a) l = m + 1; else h = m; }
        for (; l < base.length && base[l] - item.origin < b; l++) if (await covers(item, base[l])) return true;
      }
      return false;
    };
    for (const item of items) if (item.reason === "text" && !await shared(item)) {
      const i = await middle(item);
      if (i >= 0) picks.add(i);
    }
    const grid = [...picks].sort((a, b) => a - b);
    times = (grid.length <= limit ? grid : Array.from({ length: limit }, (_, i) => grid[Math.round(i * (grid.length - 1) / (limit - 1))])).map(time);
  }
  const windows = [...visible.values()], covered = new Set<Item>();
  const tiles: { t: number; clips: string[]; reason: string }[] = [];
  for (const t of times) {
    const clips = windows.filter((c) => contains(c, t)).map((c) => c.id);
    const reasons = new Set<string>();
    if (t === start) reasons.add("hook");
    for (const item of items) if (await covers(item, t)) { covered.add(item); reasons.add(item.reason); }
    tiles.push({ t, clips, reason: [...reasons].join("+") || "sample" });
  }
  const uncovered = items.filter((x) => !covered.has(x)).map(({ id, reason }) => ({ id, reason }));
  return { times, tiles, uncovered };
}
