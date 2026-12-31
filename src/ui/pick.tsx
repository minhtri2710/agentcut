// A clip's own picture (/api/match-picture) with a box a person draws with the mouse or places with the keys (match.tsx, zoom.tsx).
import { useEffect, useState } from "react";
import { t } from "./i18n.ts";
import type { ApiError } from "./types.ts";
import { keyRegion, regionOf } from "./viewer.tsx";

export type Region = [number, number, number, number];

/** the box as an op reads it: percent of the picture, two decimals, never past an edge by rounding */
export const percent = ([x, y, w, h]: Region) => {
  const n = (v: number) => Math.round(v * 10000), X = n(x), Y = n(y);
  return [X, Y, Math.min(n(w), 10000 - X), Math.min(n(h), 10000 - Y)].map((v) => v / 100 + "%");
};

export type Picture = { id: string; key: string; url?: string; error?: ApiError };
/** clip id's picture at timeline time `time` of `revision`; while the next one is on its way the last one of the same clip stays */
export function usePicture(id: string, time: number, revision: number): Picture | null {
  const key = `${id}|${time}|${revision}`;
  const [pic, setPic] = useState<Picture | null>(null);
  useEffect(() => {
    if (!id) return;
    const ctl = new AbortController();
    const wait = setTimeout(async () => { // a slider on the move asks once it rests
      try {
        const r = await fetch("/api/match-picture?" + new URLSearchParams({ id, t: String(time), revision: String(revision) }), { signal: ctl.signal });
        if (!r.ok) return setPic({ id, key, error: (await r.json()).error });
        const blob = await r.blob();
        if (!ctl.signal.aborted) setPic({ id, key, url: URL.createObjectURL(blob) });
      } catch (e) {
        if (!ctl.signal.aborted) setPic({ id, key, error: { message: (e as Error).message } });
      }
    }, 150);
    return () => { clearTimeout(wait); ctl.abort(); };
  }, [key]);
  useEffect(() => () => { if (pic?.url) URL.revokeObjectURL(pic.url); }, [pic?.url]);
  return pic?.id === id ? { ...pic, key: pic.key === key ? key : "" } : null;
}

export function PickBox({ url, old, alt, area, box, unset, pick }: { url: string; old: boolean; alt: string; area: string; box: Region; unset: boolean; pick: (r: Region) => void }) {
  const [drag, setDrag] = useState<{ box: DOMRect; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const shown = drag ? regionOf(drag.box, drag.x0, drag.y0, drag.x1, drag.y1) : box;
  const at = (i: number) => shown[i] * 100 + "%";
  return (
    <div className={"mwrap" + (old ? " old" : "")} tabIndex={0} role="application" aria-label={t("mpArea", area)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(box); }
        else if (/^Arrow/.test(e.key)) { e.preventDefault(); e.stopPropagation(); pick(keyRegion(box, e.key, e.shiftKey)); }
      }}
      onPointerDown={(e) => {
        e.preventDefault(); e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId);
        setDrag({ box: e.currentTarget.getBoundingClientRect(), x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY });
      }}
      onPointerMove={(e) => { if (drag) setDrag({ ...drag, x1: e.clientX, y1: e.clientY }); }}
      onPointerCancel={() => setDrag(null)}
      onPointerUp={(e) => { // a click (under 1% of a side) draws nothing
        if (drag && Math.abs(e.clientX - drag.x0) >= drag.box.width / 100 && Math.abs(e.clientY - drag.y0) >= drag.box.height / 100) pick(regionOf(drag.box, drag.x0, drag.y0, e.clientX, e.clientY));
        setDrag(null);
      }}>
      <img src={url} alt={alt} draggable={false} />
      <div className={"vbox mbox" + (unset && !drag ? " unset" : "")} style={{ left: at(0), top: at(1), width: at(2), height: at(3) }} />
    </div>
  );
}
