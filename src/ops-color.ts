// match_color: a clip's exposure, temperature and tint set so that its picture measures like a reference clip's (colormatch.ts).
import * as AN from "./analyze.ts";
import { speedSampler } from "./anim.ts";
import { LOOKS } from "./color.ts";
import { MATCH_FIELDS, type MatchSide } from "./colormatch.ts";
import { type Clip, clipDur, clipStart, type Dict, EditError, findClip, parseTime, resolve, sourceLen, type Timeline } from "./model.ts";
import type { OpHelpers } from "./ops.ts";
import { own } from "./own.ts";
import type { Project } from "./project.ts";
import { parseLen } from "./schema.ts";

/** frames sampled of the part a clip plays */
const SAMPLES = 5, MAX_SAMPLES = 16;
/** a match that leaves more than this (Delta E) is reported as low confidence (real pairs of the same setup end under 4) */
const DOUBT_DISTANCE = 5;

function side(p: Project, tl: Timeline, c: Clip, region: unknown, times: unknown, name: string): MatchSide {
  const a = tl.assets[c.asset];
  if (c.type !== "video" && c.type !== "image") throw new EditError(`match_color needs video or image clips; '${c.id}' is ${c.type}`, "bad_type",
    c.type === "compound" ? `expand_compound id=${c.id}, or match a clip inside it` : "pick a video or image clip");
  if (c.remove_background) throw new EditError(`'${c.id}' has its background removed: the picture measured would not be the one drawn`, "unsupported", `match before remove_background: update_clip id=${c.id} set={remove_background: null}`, undefined, { reason: "matte", clip: c.id });
  const start = clipStart(c), dur = clipDur(c), speed = Number(c.speed ?? 1) || 1, ramp = c.keyframes?.speed;
  let local = Array.from({ length: SAMPLES }, (_, i) => ((i + 0.5) * dur) / SAMPLES);
  if (times !== undefined) {
    if (!Array.isArray(times) || !times.length || times.length > MAX_SAMPLES) throw new EditError(`${name} must be 1..${MAX_SAMPLES} timeline times`, "bad_value");
    local = times.map((t) => {
      const at = parseTime(t, name) - start;
      if (!(at >= 0 && at < dur)) throw new EditError(`${name}: ${t} is outside '${c.id}' (${+start.toFixed(3)}..${+(start + dur).toFixed(3)} s)`, "bad_value");
      return at;
    });
  }
  const sampler = ramp ? speedSampler(ramp) : null;
  const offsets = c.type === "image" || c.freeze ? [0] : local.map((t) => +(sampler ? sampler(t) : t * speed).toFixed(4));
  return {
    id: c.id, offsets, ...(region === undefined ? {} : { region: fractions(region, a, c, name === "times" ? "region" : "to_region") }),
    source: {
      path: p.abs(a.path), kind: a.kind, srcW: a.width!, srcH: a.height!, srcFps: a.fps, srcIn: parseTime(c.in ?? 0), segLen: dur * speed, rate: ramp ? a.fps || tl.settings.fps : tl.settings.fps / speed,
      fit: "contain", box: [0, 0], crop: c.crop, filters: filtersAt(p, c), color: c.color, loop: !!c.loop, srcDuration: sourceLen(a as never, c.type), reverse: !!c.reverse, freeze: !!c.freeze,
      codec: a.codec, alpha: a.alpha, facts: a as never, streamGroup: a.stream_group,
    },
  };
}

/** what match_color with times [time] reads of clip id: its own picture after crop, filters and grade, at that timeline moment. The page shows it to put a region on. */
export function pictureSide(p: Project, tl: Timeline, id: string, time: number): MatchSide {
  resolve(tl);
  const [, , c] = findClip(tl, id);
  return side(p, tl, c, undefined, [time], "times");
}

/** the clip's filters as the renderer gets them: a LUT stored relative to the project is read from there */
const filtersAt = (p: Project, c: Clip) => c.filters?.map((f: Dict) => (f.type === "lut" ? { ...f, path: p.abs(String(f.path)) } : f));

/** [x, y, w, h] in px of the source picture (after the clip's crop) or "%", as fractions of it */
function fractions(region: unknown, a: Dict, c: Clip, name: string): number[] {
  if (!Array.isArray(region) || region.length !== 4) throw new EditError(`${name} must be [x, y, w, h]`, "bad_value", 'e.g. ["25%","25%","50%","50%"]');
  const crop = c.crop ?? {}, W = a.width! * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), H = a.height! * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0));
  const [x, y, w, h] = region.map((v, i) => parseLen(v, i % 2 ? H : W) / (i % 2 ? H : W));
  if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 + 1e-6 && y + h <= 1 + 1e-6)) throw new EditError(`${name} ${JSON.stringify(region)} is not inside the ${Math.round(W)}x${Math.round(H)} picture of '${c.id}'`, "bad_value", "x, y from the picture's top left; w, h above 0");
  return [x, y, w, h].map((v) => +v.toFixed(5));
}

export function registerColorOps(h: OpHelpers) {
  h.op("match_color", "Set a video or image clip's color exposure, temperature and tint so that its picture measures like the reference clip to (as graded), keeping the rest of its grade. " +
    "Without regions the whole pictures are compared: an ESTIMATE that a different subject can mislead, so give region and to_region on the same person or object (two people's skin differs by nature) when you can, and look at the result. " +
    "Changes nothing when no better match is measured; refuses a picture too dark, clipped, black and white or too small to measure.",
    { id: "clip to change", to: "reference clip id or ref", region: "[x,y,w,h] of id's source picture, px or \"%\"", to_region: "the same of the reference", times: "timeline times inside id to sample (default: 5 of the part it plays)", to_times: "the same of the reference" }, (p, tl, a) => {
      if (a.id === undefined || a.to === undefined) throw new EditError("match_color needs id and to", "missing_arg", "e.g. {op:'match_color', id:'vid2', to:'vid1'}");
      resolve(tl);
      const [, , c] = findClip(tl, h.resolveRef(tl, String(a.id))), [, , ref] = findClip(tl, h.resolveRef(tl, String(a.to)));
      if (c === ref) throw new EditError(`'${c.id}' cannot be matched to itself`, "bad_value", "to is the clip to look like");
      const clip = side(p, tl, c, a.region, a.times, "times"), other = side(p, tl, ref, a.to_region, a.to_times, "to_times");
      const now = { ...(own(LOOKS, c.color?.look) ?? {}), ...c.color };
      const res = AN.analysis(p, { kind: "color_match", clip, ref: other, start: MATCH_FIELDS.map((k) => Number(now[k] ?? 0)) });
      if (res.changed) c.color = { ...c.color, ...res.set };
      const regions = a.region !== undefined && a.to_region !== undefined;
      // the three fields close a difference of light; what they leave behind, or have to reach far for, is a difference of content
      const doubtful = res.at_limit.length > 0 || res.after.distance > DOUBT_DISTANCE; // also when nothing changed: the pictures are still that far apart
      const warnings = [
        ...(regions ? [] : ["estimate: whole pictures were compared, and a different subject or background can mislead it; look at the result, undo if wrong, or give region and to_region on the same person or object"]),
        ...(res.changed ? [] : ["nothing changed: no values of these three fields measure closer to the reference"]),
        ...(res.at_limit.length ? [`${res.at_limit.join(", ")} held at ${regions ? "the field's limit" : "the furthest an estimate goes"}`] : []),
        ...(doubtful ? [`LOW CONFIDENCE (difference left: ${res.after.distance} Delta E): the pictures likely differ in more than light; check preview_frame, and undo if it looks worse`] : []),
      ];
      return { id: c.id, to: ref.id, changed: res.changed, set: res.set, before: res.before, after: res.after, at_limit: res.at_limit, confidence: doubtful ? "low" : regions ? "regions" : "estimate", warnings };
    });
}
