// Contact sheets use the compositor's resolved layers, not a second interpretation of magnetic or pinned clips.
import { animationDuration, Mods, REVEAL_DEFAULTS, transitionMods, transitionProgress } from "./anim.ts";
import { glitchRng } from "./effects.ts";
import { captionPages, captionWords, PAGE_POP, pageSpans, WORD_POP } from "./captions.ts";
import { type Clip, clipDur, resolve, TEXTY, type Timeline, totalDuration, type Track, transitionOf, visualPlan } from "./model.ts";
import { transitionSpan } from "./pair.ts";
import { revealCount } from "./text.ts";

type Span = [number, number]; // half open, seconds relative to origin
interface Window { id: string; origin: number; spans: Span[] }
interface Item extends Window { reason: "shot" | "text" | "transition"; inProgress?: (t: number) => boolean }
const EPS = 1e-9; // render.ts layerQuery
const contains = ({ origin, spans }: Window, t: number) => spans.some(([a, b]) => a <= t - origin && t - origin < b);
const covers = (item: Item, t: number) => contains(item, t) && (!item.inProgress || item.inProgress(t));

export const sheetFrameIndex = (t: number, start: number, frames: number, fps: number) =>
  Math.min(frames - 1, Math.max(0, Math.floor((t - start) * fps + 1e-8)));

/** A captions clip can be active for seconds without any page on screen. */
function captionWindows(c: Clip) {
  const words = captionWords(c), pages = captionPages(words, c.max_words);
  const visible = pageSpans(words, pages), stable: Span[] = [];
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

/** tl has absolute media paths (including .srt). Explicit samples keep their spacing and repeats. */
export function planSheet(tl: Timeline, limit: number, samples?: number[], range?: { start: number; end: number; frames: number }) {
  const T = totalDuration(resolve(tl)), fps = tl.settings.fps, start = range?.start ?? 0, end = range?.end ?? T;
  const frames = range?.frames ?? Math.max(1, Math.round(T * fps));
  const time = (i: number) => start + i / fps;
  const visible = new Map<Clip, Window>(), items: Item[] = [];
  // As in editorial review, prefer the first visible magnetic track, but skip tracks without shots.
  // Text has its own coverage on every track; free edits use the first track with pictures.
  const hasShots = (tr: Track) => {
    for (const layer of visualPlan(tr, true)) if (layer.start < T) return true;
    return false;
  };
  const main = tl.tracks.find((tr) => tr.magnetic && hasShots(tr)) ?? tl.tracks.find(hasShots);
  for (const tr of tl.tracks) {
    const layers = [...visualPlan(tr)], blends = new Map<Clip, Span[]>();
    for (const { clip, prev, start: a, duration } of layers) {
      const spec = transitionOf(clip);
      if (!prev || !spec) continue;
      const length = transitionSpan(spec.duration, duration, clipDur(prev)), b = a + length;
      if (b <= start || a >= end || b <= a) continue;
      for (const c of [prev, clip]) {
        if (!blends.has(c)) blends.set(c, []);
        blends.get(c)!.push([a, b]);
      }
      // Audit the same clip-local windows as tiles[].clips, including pauses on either side.
      const inProgress = (t: number) => {
        const p = transitionProgress(spec.ease, t - a, length);
        if (p < 0.25 || p > 0.75) return false; // near a boundary even nonzero progress can round to a cut
        const from = visible.get(prev), to = visible.get(clip);
        if (!from || !to || !contains(from, t) || !contains(to, t)) return false;
        if (spec.type !== "glitch") return true;
        // Only one side is drawn. Use its local clock and the intensity assigned by the renderer.
        const incoming = new Mods(), outgoing = new Mods();
        transitionMods(spec.type, p, incoming, outgoing, tl.settings.width, tl.settings.height);
        const [side, mods] = incoming.opacity ? [to, incoming] : [from, outgoing];
        return !!glitchRng(t - side.origin, fps, mods.fx[0].p);
      };
      items.push({ id: clip.id, origin: 0, reason: "transition", spans: [[Math.max(start, a), Math.min(end, b)]], inProgress });
    }
    for (const { clip: c, start: s, duration: d } of layers) {
      const e = s + d, id = c.id;
      if (e <= start || s >= end) continue;
      // Like Layer.captionFrame, subtract the clip start before comparing a word or page boundary.
      const captions = c.type === "captions" ? captionWindows(c) : undefined;
      visible.set(c, { id, origin: s, spans: captions ? captions.visible.map(([a, b]) => [a, Math.min(d - EPS, b)]) : [[-EPS, d - EPS]] });
      const text = TEXTY.has(c.type);
      if (!text && tr !== main) continue;
      let a = Math.max(start - s, EPS), b = Math.min(end - s, d - EPS);
      if (text) {
        a = Math.max(a, animationDuration(c, "enter", d));
        b = Math.min(b, d - animationDuration(c, "exit", d) + EPS);
        if (c.reveal) {
          const r = { ...REVEAL_DEFAULTS, ...c.reveal };
          a = Math.max(a, r.duration + (revealCount(c.text, r.unit, c.uppercase) - 1) * r.stagger);
        }
      }
      const spans: Span[] = captions ? captions.stable.map(([l, h]) => [Math.max(a, l), Math.min(b, h)]) : [[a, b]];
      items.push({ id, origin: s, reason: text ? "text" : "shot", spans: outside(spans, (blends.get(c) ?? []).map(([l, h]) => [l - s, h - s])) });
    }
  }

  // Find a real frame, not a rounded millisecond on the wrong side of a cut. Prefer the widest usable interval.
  function middle({ origin, spans, inProgress }: Item) {
    let best = -1, width = -1;
    for (const [a, b] of spans) {
      let first = Math.max(0, Math.floor((origin + a - start) * fps)), last = Math.min(frames - 1, Math.ceil((origin + b - start) * fps));
      while (first <= last && time(first) - origin < a) first++;
      while (last >= first && time(last) - origin >= b) last--;
      if (last >= first && last - first > width) {
        width = last - first;
        const mid = (origin + (a + b) / 2 - start) * fps;
        if (inProgress) {
          // A transition has one span. Try its frames nearest the midpoint first, later on a tie.
          let right = Math.ceil(mid), left = right - 1;
          while (left >= first || right <= last) {
            const i = left < first || (right <= last && right - mid <= mid - left) ? right++ : left--;
            if (inProgress(time(i))) return i;
          }
        } else best = Math.max(first, Math.min(last, Math.round(mid)));
      }
    }
    return best;
  }
  let times = range ? samples?.map((t) => time(sheetFrameIndex(t, start, frames, fps))) : samples;
  if (!times) {
    // Aim for the midpoint, but audit the actual blend span, including off-grid explicit samples.
    const picks = new Set([0]);
    for (const item of items) if (item.reason !== "text") {
      const i = middle(item);
      if (i >= 0) picks.add(i);
    }
    const base = [...picks].sort((a, b) => a - b).map(time);
    const shared = ({ origin, spans }: Item) => spans.some(([a, b]) => {
      let l = 0, h = base.length;
      while (l < h) { const m = (l + h) >>> 1; if (base[m] - origin < a) l = m + 1; else h = m; }
      return l < base.length && base[l] - origin < b;
    });
    for (const item of items) if (item.reason === "text" && !shared(item)) {
      const i = middle(item);
      if (i >= 0) picks.add(i);
    }
    const grid = [...picks].sort((a, b) => a - b);
    times = (grid.length <= limit ? grid : Array.from({ length: limit }, (_, i) => grid[Math.round(i * (grid.length - 1) / (limit - 1))])).map(time);
  }
  const windows = [...visible.values()], covered = new Set<Item>();
  const tiles = times.map((t) => {
    const clips = windows.filter((c) => contains(c, t)).map((c) => c.id);
    const reasons = new Set<string>();
    if (t === start) reasons.add("hook");
    for (const item of items) if (covers(item, t)) { covered.add(item); reasons.add(item.reason); }
    return { t, clips, reason: [...reasons].join("+") || "sample" };
  });
  const uncovered = items.filter((x) => !covered.has(x)).map(({ id, reason }) => ({ id, reason }));
  return { times, tiles, uncovered };
}
