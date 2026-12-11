import { clipDur, EditError, parseLen, parseTime, round6, type Clip, type Timeline } from "./model.ts";
import { CAMERA_PROPS, hasZoom, zoomMoves, type Camera, type Rect, type Region, type ZoomMove } from "./zoom-keys.ts";

export function zoomRect(value: unknown): Rect {
  if (!Array.isArray(value) || value.length !== 4 || value.some((v) => typeof v !== "number" || !Number.isFinite(v)) ||
    value[0] < 0 || value[1] < 0 || value[2] <= 0 || value[3] <= 0 ||
    value[0] + value[2] > 1 + 1e-9 || value[1] + value[3] > 1 + 1e-9)
    throw new EditError("zoom needs a rectangle inside the picture", "bad_value", "use rect: [x, y, width, height], as fractions from 0 to 1");
  return value as Rect;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function cameraFlips(filters: Clip["filters"]): [boolean, boolean] {
  let x = false, y = false;
  for (const filter of Array.isArray(filters) ? filters : []) {
    const type = typeof filter === "string" ? filter : filter?.type;
    if (type === "hflip") x = !x;
    if (type === "vflip") y = !y;
  }
  return [x, y];
}

export function remapZoomFocus(c: Clip, previous: [boolean, boolean]) {
  const current = cameraFlips(c.filters);
  for (const [i, prop] of ["focus_x", "focus_y"].entries()) {
    if (current[i] === previous[i] || !c.keyframes[prop]) continue;
    c.keyframes[prop] = c.keyframes[prop].map((key: any) => Array.isArray(key) ?
      [key[0], 1 - Number(key[1]), ...key.slice(2)] : { ...key, v: 1 - Number(key.v ?? key.value ?? 0) });
  }
}

export function zoomWindow(tl: Timeline, c: Clip): [number, number] {
  const asset = tl.assets[c.asset];
  if (c.type !== "video" || (c.fit ?? "cover") !== "cover" || c.crop || !asset?.width || !asset?.height)
    throw new EditError(`clip '${c.id}' cannot use zoom_to`, "bad_type", "use an uncropped video clip with fit: cover");
  if ((!hasZoom(c.keyframes?.scale) && CAMERA_PROPS.some((p) => c.keyframes?.[p])) || c.pending?.auto_reframe)
    throw new EditError(`clip '${c.id}' already animates scale or focus`, "zoom_conflict", "clear its scale, focus_x and focus_y keyframes and finish any pending auto_reframe before using zoom_to");
  if (c.scale !== undefined && c.scale !== 1)
    throw new EditError(`clip '${c.id}' already has a static scale`, "zoom_conflict", "set scale to 1 before using zoom_to");
  const { width, height } = tl.settings;
  const ratio = (c.size ? parseLen(c.size[0], width) / parseLen(c.size[1], height) : width / height) / (asset.width / asset.height);
  return [Math.min(1, ratio), Math.min(1, 1 / ratio)];
}

function target([x, y, w, h]: Rect, [vw, vh]: [number, number]): Camera {
  const scale = clamp(Math.min(vw / w, vh / h), 1, 1 / 0.3);
  const hw = vw / (2 * scale), hh = vh / (2 * scale);
  return [scale, clamp(x + w / 2, hw, 1 - hw), clamp(y + h / 2, hh, 1 - hh)];
}

export function setZoom(tl: Timeline, c: Clip, move: ZoomMove) {
  const view = zoomWindow(tl, c), end = clipDur(c);
  const moves = zoomMoves(c.keyframes?.scale);
  if (move.at < 0 || move.duration < 0.001 || move.hold < 0 || move.at + move.duration + move.hold > end + 1e-9)
    throw new EditError("the zoom ramp and hold must lie inside the clip", "bad_value", "use clip-local at >= 0, duration >= 0.001 and hold >= 0 seconds");
  const list = [...moves.filter((z) => Math.abs(z.at - move.at) > 1e-7), move].sort((a, b) => a.at - b.at);
  for (let i = 1; i < list.length; i++) if (list[i].at < list[i - 1].at + list[i - 1].duration + list[i - 1].hold - 1e-9)
    throw new EditError("zoom ramps and holds overlap", "zoom_conflict", "start the next zoom during the return ramp or later; reuse at to edit an existing zoom");
  const home: Camera = [1, clamp(Number(c.focus?.[0] ?? 0.5), view[0] / 2, 1 - view[0] / 2),
    clamp(Number(c.focus?.[1] ?? 0.5), view[1] / 2, 1 - view[1] / 2)];
  const keys = CAMERA_PROPS.map(() => [] as { t: number; v: number; ease: string; zoom_rect?: Rect; zoom_hold?: boolean }[]);
  const [flipX, flipY] = cameraFlips(c.filters);
  function push(t: number, camera: Camera, meta: { zoom_rect?: Rect; zoom_hold?: boolean } = {}) {
    t = round6(t);
    keys.forEach((points, i) => {
      if (points.at(-1)?.t === t) return;
      points.push({ t, v: camera[i], ease: "smootherstep", ...(i === 0 ? meta : {}) });
    });
  }
  let from = home;
  list.forEach((z, i) => {
    const [x, y, w, h] = z.rect;
    const dest = target([flipX ? 1 - x - w : x, flipY ? 1 - y - h : y, w, h], view);
    const arrived = z.at + z.duration, leave = arrived + z.hold;
    push(z.at, from);
    push(arrived, dest, { zoom_rect: z.rect });
    if (z.hold) push(leave, dest, { zoom_hold: true });
    const next = list[i + 1]?.at ?? Infinity;
    const back = Math.max(leave, Math.min(end, leave + z.duration));
    if (next < back - 1e-9) from = dest;
    else { if (back > leave) push(back, home); from = home; }
  });
  const kf = (c.keyframes ??= {});
  CAMERA_PROPS.forEach((p, i) => { kf[p] = keys[i]; });
  return { id: c.id, keyframes: kf };
}

export type Cut = [number, number];
export function zoomCuts(value: unknown): Cut[] {
  if (!Array.isArray(value) || value.some((v) => !Array.isArray(v) || v.length !== 2 || v.some((n) => typeof n !== "number" || !Number.isFinite(n)) || v[0] < 0 || v[0] >= v[1]))
    throw new EditError("expected cut regions as [start, end] pairs", "bad_value", "use clip-local seconds, for example cuts: [[5, 8]]");
  return value;
}

export function suggestZooms(c: Clip, regions: Region[], limit: number | undefined, cuts: Cut[]) {
  const sourceIn = parseTime(c.in ?? 0), speed = Number(c.speed ?? 1), length = clipDur(c);
  const ramp = 0.4, maxPerMinute = limit ?? 2;
  const budget = Math.max(1, limit === undefined ? Math.round(length / 45) : Math.ceil(length * limit / 60));
  const moves = zoomMoves(c.keyframes?.scale);
  const reserved: Cut[] = moves.flatMap(({ at, duration, hold }, i) => {
    const start = Math.max(0, at), end = Math.min(length, at + 2 * duration + hold, moves[i + 1]?.at ?? Infinity);
    return end > start ? [[start, end]] : [];
  });
  const ops: ({ op: "zoom_to"; id: string } & ZoomMove)[] = [];
  for (const r of regions.slice().sort((a, b) => b.score - a.score || a.start - b.start)) {
    if (reserved.length >= budget) break;
    if (r.score < 0.45) continue;
    const at = round6((r.start - sourceIn) / speed - ramp);
    const end = round6(Math.min(length, (r.end - sourceIn) / speed + ramp, at + 12));
    if (at < 0 || end - at < 1.5 - 1e-9 || cuts.some(([a, b]) => a < end && b > at) ||
      reserved.some(([a, b]) => a < end + 8 && b > at - 8)) continue;
    const starts = [...reserved.map(([s]) => s), at].sort((a, b) => a - b);
    if (starts.some((s, i) => i >= maxPerMinute && s - starts[i - maxPerMinute] < 60)) continue;
    const [x, y, w, h] = r.rect, width = Math.max(w, 0.3), height = Math.max(h, 0.3);
    const rect: Rect = [clamp(x + (w - width) / 2, 0, 1 - width), clamp(y + (h - height) / 2, 0, 1 - height), width, height];
    ops.push({ op: "zoom_to", id: c.id, rect, at, duration: ramp, hold: round6(end - at - 2 * ramp) });
    reserved.push([at, end]);
  }
  return ops.sort((a, b) => a.at - b.at);
}
