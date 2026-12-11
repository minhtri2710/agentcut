import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import { api, ops } from "./api.ts";
import { t } from "./i18n.ts";
import { fail } from "./messages.ts";
import { changed, findClip, st, trackOf } from "./state.ts";
import { dur, num, start } from "./time.ts";
import type { Clip } from "./types.ts";
import { clamp, dragRect, MIN_RECT, type Grip, type Point } from "./zoom-gesture.ts";
import { CAMERA_PROPS, hasZoom, zoomMoves, type Rect, type Region, type ZoomMove } from "../zoom-keys.ts";

const scans = new Map<string, Region[] | "loading">();
const mediaKey = (c: Clip, path: string) => JSON.stringify([c.asset, path]);
const sec = (value: number) => +value.toFixed(6);

export function ZoomHeat({ clip, path }: { clip: Clip; path: string }) {
  const regions = scans.get(mediaKey(clip, path));
  if (!Array.isArray(regions) || clip.reverse || clip.loop || clip.freeze || clip.keyframes?.speed) return null;
  const sourceIn = num(clip.in || 0), length = dur(clip) * Number(clip.speed ?? 1);
  if (!(length > 0)) return null;
  return <div className="zoom-heat" role="img" aria-label={t("activityHeat")}>{regions.map(({ start, end, score }) => {
    const left = clamp((start - sourceIn) / length), right = clamp((end - sourceIn) / length);
    return right > left && <span key={start} style={{ left: (left * 100) + "%", width: ((right - left) * 100) + "%", opacity: score }} />;
  })}</div>;
}

type Draft = ZoomMove & { revision: number; sourceAt: number };
const grips = [
  [-1, -1, "nwse"], [0, -1, "ns"], [1, -1, "nesw"], [-1, 0, "ew"],
  [1, 0, "ew"], [-1, 1, "nesw"], [0, 1, "ns"], [1, 1, "nwse"],
] as const;
function point(ev: PointerEvent<SVGSVGElement>, w: number, h: number): Point | undefined {
  const matrix = ev.currentTarget.getScreenCTM();
  if (!matrix) return;
  const xy = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(matrix.inverse());
  return [clamp(xy.x / w), clamp(xy.y / h)];
}

export function useZoomEditor(stopPlay: () => void) {
  const drafts = useRef(new Map<string, Draft>());
  const gesture = useRef<{ id: number; start: Point; rect: Rect; mode: "draw" | "move" | Grip } | null>(null);
  const [open, setOpen] = useState<string | null>(null), [saving, setSaving] = useState(false);
  const [, bump] = useState(0);
  const c = st.V && !st.path.length && st.sel ? findClip(st.sel) : null;
  const a = c && st.S?.timeline.assets[c.asset];
  const eligible = c?.type === "video" && !trackOf(c.id)?.locked && !c.reverse &&
    !c.loop && !c.freeze && !c.keyframes?.speed && !c.crop && (c.fit ?? "cover") === "cover";
  if (!eligible || !c || !a?.path || !a.width || !a.height || !st.S) return { controls: null, overlay: null };
  const { width: w, height: h } = a;
  const key = mediaKey(c, a.path), draftKey = JSON.stringify([c.id, key]), asset = encodeURIComponent(c.asset), rev = st.S.revision;
  const draft = open === draftKey ? drafts.current.get(draftKey) : undefined;
  const local = clamp(st.t - start(c), 0, dur(c)), scan = scans.get(key);
  const canEdit = (c.scale === undefined || c.scale === 1) && !c.pending?.auto_reframe &&
    (hasZoom(c.keyframes?.scale) || !CAMERA_PROPS.some((p) => c.keyframes?.[p]));
  const active = zoomMoves(c.keyframes?.scale).findLast((m) => m.at <= local + 1e-6 && local <= m.at + m.duration + m.hold + 1e-6);
  const put = (d: Draft) => { drafts.current.set(draftKey, d); bump((n) => n + 1); };
  const update = (rect: Rect) => { if (draft) put({ ...draft, rect }); };
  const begin = () => {
    stopPlay();
    if (!drafts.current.has(draftKey)) {
      const at = sec(Math.min(local, Math.max(0, dur(c) - 0.8)));
      const duration = sec(Math.min(0.4, (dur(c) - at) / 2));
      const hold = sec(Math.min(1.5, Math.max(0, dur(c) - at - 2 * duration)));
      const m: ZoomMove = active ?? { at, duration, hold, rect: [0.3, 0.3, 0.4, 0.4] };
      put({ ...m, revision: rev, sourceAt: num(c.in || 0) + local * Number(c.speed ?? 1) });
    }
    setOpen(draftKey);
  };
  const analyze = () => {
    scans.set(key, "loading"); changed();
    api("/api/activity/" + asset).then((r) => { scans.set(key, r.regions); changed(); },
      (error) => { scans.delete(key); changed(); fail(error); });
  };
  const save = async () => {
    if (!draft) return;
    const { revision, sourceAt: _sourceAt, ...move } = draft;
    setSaving(true);
    try {
      if (await ops([{ op: "zoom_to", id: c.id, ...move }], "zoom " + c.id, revision)) {
        drafts.current.delete(draftKey);
        setOpen(null);
      }
    } finally { setSaving(false); }
  };
  const onKeyDown = (ev: KeyboardEvent<SVGSVGElement>) => {
    if (!draft || saving || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key)) return;
    ev.preventDefault(); ev.stopPropagation();
    const [x, y, rw, rh] = draft.rect;
    const dx = ev.key === "ArrowLeft" ? -0.01 : ev.key === "ArrowRight" ? 0.01 : 0;
    const dy = ev.key === "ArrowUp" ? -0.01 : ev.key === "ArrowDown" ? 0.01 : 0;
    update(ev.shiftKey ? [x, y, clamp(rw + dx, MIN_RECT, 1 - x), clamp(rh + dy, MIN_RECT, 1 - y)] :
      [clamp(x + dx, 0, 1 - rw), clamp(y + dy, 0, 1 - rh), rw, rh]);
  };
  const onDrag = (ev: PointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    if (!g || g.id !== ev.pointerId || !ev.currentTarget.hasPointerCapture(ev.pointerId) || saving) return;
    const p = point(ev, w, h);
    if (p) update(dragRect(g.rect, g.start, p, g.mode));
  };
  const overlay = draft && <svg className="zoom-editor" viewBox={`0 0 ${w} ${h}`} tabIndex={0} aria-label={t("zoomRect")}
    aria-describedby="zoom-instructions" onKeyDown={onKeyDown}
    onPointerDown={(ev) => {
      if (ev.button !== 0 || saving || gesture.current) return;
      const pos = point(ev, w, h);
      if (!pos) return;
      const target = ev.target as SVGElement, grip = target.dataset.grip;
      const mode = grip === undefined ? (target.classList.contains("zoom-rect") ? "move" : "draw") :
        [grips[+grip][0], grips[+grip][1]] as const;
      gesture.current = { id: ev.pointerId, start: pos, rect: draft.rect, mode };
      ev.currentTarget.focus();
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }}
    onPointerMove={onDrag} onPointerUp={onDrag}
    onLostPointerCapture={(ev) => { if (gesture.current?.id === ev.pointerId) gesture.current = null; }}
    onPointerCancel={(ev) => {
      if (gesture.current?.id === ev.pointerId) { update(gesture.current.rect); gesture.current = null; }
    }}>
    <rect width={w} height={h} fill="black" />
    <image href={`/api/thumb/${asset}?t=${draft.sourceAt.toFixed(3)}`} width={w} height={h} />
    <rect className="zoom-rect" x={draft.rect[0] * w} y={draft.rect[1] * h} width={draft.rect[2] * w} height={draft.rect[3] * h} />
    {grips.map(([gx, gy, cursor], i) => {
      const [x, y, rw, rh] = draft.rect;
      const a = x + rw * (gx + 1) / 2, b = y + rh * (gy + 1) / 2;
      return !gx || !gy ? <line key={i} data-grip={i} className="zoom-edge" style={{ cursor: `${cursor}-resize` }}
        x1={(gx ? a : x) * w} x2={(gx ? a : x + rw) * w} y1={(gy ? b : y) * h} y2={(gy ? b : y + rh) * h} /> : null;
    })}
    {grips.map(([gx, gy, cursor], i) => gx && gy ? <circle key={i} data-grip={i} className="zoom-grip" style={{ cursor: `${cursor}-resize` }}
      cx={(draft.rect[0] + (gx > 0 ? draft.rect[2] : 0)) * w} cy={(draft.rect[1] + (gy > 0 ? draft.rect[3] : 0)) * h}
      r={Math.min(w, h) * 0.012} /> : null)}
  </svg>;
  const controls = <div className="zoom-controls">
    {draft ? <>
      <Button size="sm" label={t("zoomSave")} isDisabled={saving || draft.revision !== rev} onClick={() => void save()} />
      <Button size="sm" variant="ghost" label={t("zoomClose")} isDisabled={saving} onClick={() => setOpen(null)} />
      {draft.revision !== rev && <Button size="sm" label={t("zoomRebase")} isDisabled={saving} onClick={() => put({ ...draft, revision: rev })} />}
      <span id="zoom-instructions" className="mut">{t("zoomInstructions", draft.at.toFixed(2))}</span>
    </> : <>
      <Button size="sm" variant="ghost" label={scan === "loading" ? t("activityLoading") : t("activityScan")} isDisabled={scan === "loading"} onClick={analyze} />
      <Button size="sm" variant="ghost" label={t(drafts.current.has(draftKey) ? "zoomResume" : active ? "zoomEdit" : "zoomAdd")} isDisabled={!canEdit || dur(c) < 0.002 || !!st.play} onClick={begin} />
      {Array.isArray(scan) && <span className="mut" role="status">{t("activityRegions", scan.length)}</span>}
    </>}
  </div>;
  return { controls, overlay };
}
