// suggest_zooms: what screen.ts saw happen in a clip's source, as zooms on the timeline. Reads only; each suggestion carries the add_zoom that makes it.
import { type Clip, clipDur, clipStart, EditError, findClip, parseTime, resolve, round6, type Timeline } from "./model.ts";
import type { Project } from "./project.ts";
import { type Event, type Kind, screenEvents } from "./screen.ts";
import { type Hold, insert, RAMP, restState, same, shown, stateFor, type State, visible, zoomsOf, zoomTarget } from "./zoom.ts";

/** suggestions magnify no more than this: a screen's text stays sharp and the eye keeps its place */
const SUGGEST_MAX = 2.2;
/** a zoom below this is not worth making where the view shows the place anyway */
const WORTH = 1.25;
/** seconds the move in ends before the change, and the zoom stays after the last one */
const LEAD = 0.2, READ = 1.2;
const LONGEST = 12;
/** two zooms that start closer than this are too many for a viewer */
const APART = 3;

export interface Suggestion { start: number; end: number; region: string[]; zoom: number; reason: Kind; why: string; confidence: number; op: { op: "add_zoom"; id: string; region: string[]; start: number; end: number } }

const WHY: Record<Kind, string> = { typing: "text is typed here", opened: "something opens or appears here", changed: "something changes here" };

/** the event's box as fractions of the picture the clip draws (cropped, mirrored), or null when the crop leaves most of it out */
function inPicture(c: Clip, [x, y, w, h]: Event["box"]): number[] | null {
  const crop = c.crop ?? {}, [l, r, t, b] = ["left", "right", "top", "bottom"].map((k) => Number(crop[k] ?? 0));
  const flips = (c.filters ?? []).map((f: any) => (typeof f === "string" ? f : f?.type));
  // the renderer crops, then mirrors what is left
  let x0 = Math.max(0, (x - l) / (1 - l - r)), y0 = Math.max(0, (y - t) / (1 - t - b)), x1 = Math.min(1, (x + w - l) / (1 - l - r)), y1 = Math.min(1, (y + h - t) / (1 - t - b));
  if (flips.filter((f: string) => f === "hflip").length % 2) [x0, x1] = [1 - x1, 1 - x0];
  if (flips.filter((f: string) => f === "vflip").length % 2) [y0, y1] = [1 - y1, 1 - y0];
  return (x1 - x0) * (y1 - y0) > 0.5 * ((w * h) / ((1 - l - r) * (1 - t - b))) ? [x0, y0, x1 - x0, y1 - y0] : null;
}

/** what the zoom shows of a box: it with room around it; a box wider than the view is shown from its left, where its text begins */
function frameOf(tl: Timeline, c: Clip, [x, y, w, h]: number[]): State {
  const [ax, ay] = visible(tl, c), pw = Math.min(1, w * 1.3 + 0.02), ph = Math.min(1, h * 1.3 + 0.02);
  const left = pw > ax ? Math.max(0, x - 0.02) : Math.min(1 - pw, Math.max(0, x + w / 2 - pw / 2));
  return stateFor(tl, c, [left, Math.min(1 - ph, Math.max(0, y + h / 2 - ph / 2)), Math.min(pw, ax), Math.min(ph, ay)], SUGGEST_MAX);
}

const union = (a: number[], b: number[]) => {
  const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
  return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y];
};

interface Plan { start: number; end: number; box: number[]; kind: Kind; confidence: number }

/** The events (seconds of the source file) as zooms on clip c, leaving out what the view shows large enough already and what is zoomed already. */
export function plan(tl: Timeline, c: Clip, events: Event[]): Suggestion[] {
  const cs = clipStart(c), d = clipDur(c), cin = parseTime(c.in ?? 0), speed = Number(c.speed ?? 1) || 1;
  const rest = restState(tl, c), held = zoomsOf(tl, c);
  const worth = (s: State, box: number[]) => {
    const [x, y, w, h] = shown(tl, c, rest), inView = box[0] >= x - 0.01 && box[1] >= y - 0.01 && box[0] + box[2] <= x + w + 0.01 && box[1] + box[3] <= y + h + 0.01;
    return !same(s, rest) && (s.zoom >= WORTH || !inView);
  };
  const plans: Plan[] = [];
  for (const e of events) {
    const box = inPicture(c, e.box);
    if (!box) continue;
    const t0 = (e.t0 - cin) / speed, t1 = (e.t1 - cin) / speed;
    if (t0 < 0 || t0 >= d) continue;
    const start = Math.max(0, t0 - RAMP - LEAD), end = Math.min(d, Math.max(t1 + READ + RAMP, start + 2 * RAMP + 1.4));
    if (end - start < 2 * RAMP + 0.6 || !worth(frameOf(tl, c, box), box)) continue;
    const next: Plan = { start, end, box, kind: e.kind, confidence: e.confidence }, prev = plans[plans.length - 1];
    if (prev && next.start < prev.end) {
      const both = union(prev.box, next.box);
      // the same place, or close enough to be shown together: one longer zoom
      if (frameOf(tl, c, both).zoom >= Math.min(frameOf(tl, c, prev.box).zoom, frameOf(tl, c, next.box).zoom) * 0.75 && worth(frameOf(tl, c, both), both) && next.end - prev.start <= LONGEST) {
        prev.end = Math.max(prev.end, next.end); prev.box = both;
        if (next.confidence > prev.confidence) { prev.kind = next.kind; prev.confidence = next.confidence; }
        continue;
      }
    }
    if (prev && next.start - prev.start < APART) {
      if (next.confidence > prev.confidence) plans[plans.length - 1] = next;
      continue;
    }
    // another place: the earlier zoom ends where this one arrives
    if (prev && next.start < prev.end) prev.end = next.start + RAMP;
    plans.push(next);
  }
  const out: Suggestion[] = [];
  let holds: Hold[] = held;
  for (const p of plans) {
    const s = frameOf(tl, c, p.box), region = shown(tl, c, s).map((v) => `${+(v * 100).toFixed(2)}%`);
    const start = round6(cs + p.start), end = round6(cs + Math.min(p.end, p.start + LONGEST));
    // a suggestion the op would refuse (a zoom already there) is not offered
    try { holds = insert(holds, s, round6(start - cs), round6(end - cs), RAMP); }
    catch (e) { if (e instanceof EditError && e.code === "zoom_conflict") continue; throw e; }
    out.push({ start, end, region, zoom: s.zoom, reason: p.kind, why: WHY[p.kind], confidence: p.confidence, op: { op: "add_zoom", id: c.id, region, start, end } });
  }
  return out;
}

export async function suggestZooms(p: Project, tl: Timeline, id: string, signal?: AbortSignal) {
  resolve(tl);
  const [, , c] = findClip(tl, id);
  zoomTarget(c);
  if (c.type !== "video") throw new EditError(`'${c.id}' is a still picture: nothing happens in it`, "bad_type", "suggestions read a screen recording; add_zoom zooms a picture by hand");
  const not = c.keyframes?.speed ? "a speed ramp" : c.reverse ? "reverse" : c.freeze ? "a freeze" : c.loop ? "a loop" : null;
  if (not) throw new EditError(`suggestions are not worked out for '${c.id}': it has ${not}`, "unsupported", "zoom it by hand with add_zoom");
  zoomsOf(tl, c); // refused before anything is read
  const a = tl.assets[c.asset], speed = Number(c.speed ?? 1) || 1, from = parseTime(c.in ?? 0);
  const to = Math.min(from + clipDur(c) * speed, a.duration ?? Infinity);
  const { events, cached } = await screenEvents(p.root, p.abs(a.path), a.width!, a.height!, from, to, signal);
  return { id: c.id, revision: tl.revision, zooms: plan(tl, c, events), events: events.length, cached };
}
