// A custom easing curve, a cubic Bezier [x1, y1, x2, y2] (ease.ts): drawn, shaped by dragging its two handles or by the arrow keys, and typed as numbers.
// Every change is one commit. The server judges the values (nothing is clamped on the way there); a refused one puts the saved curve back.
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { BEZIER_Y, type Bezier, ease } from "../ease.ts";
import { t } from "./i18n.ts";
import { blurOnEnter, Num } from "./kit.tsx";

const NAMES = ["x1", "y1", "x2", "y2"];
/** drawing units: progress 0..1 across WIDE, and BEZIER_Y's range down the height */
const PAD = 12, WIDE = 200, UNIT = 60, W = WIDE + 2 * PAD, H = (BEZIER_Y[1] - BEZIER_Y[0]) * UNIT + 2 * PAD;
const X = (x: number) => PAD + x * WIDE, Y = (y: number) => PAD + (BEZIER_Y[1] - y) * UNIT;
const round = (v: number) => Math.round(v * 100) / 100;
const within = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** a handle moved by hand stays in the editor's frame; typed numbers are sent as typed */
const moved = (c: Bezier, handle: 0 | 1, x: number, y: number): Bezier => {
  const next = c.slice() as Bezier;
  next[2 * handle] = round(within(x, 0, 1)); next[2 * handle + 1] = round(within(y, BEZIER_Y[0], BEZIER_Y[1]));
  return next;
};

export function CurveEditor({ value, disabled, onCommit }: { value: Bezier; disabled: boolean; onCommit: (c: Bezier) => Promise<unknown> }) {
  const saved = JSON.stringify(value);
  const [draft, setDraft] = useState<Bezier | null>(null), [refused, setRefused] = useState(0);
  const busy = useRef(false), queued = useRef<Bezier | null>(null), dragging = useRef<{ handle: 0 | 1; to: Bezier | null } | null>(null), latest = useRef(onCommit);
  latest.current = onCommit;
  const curve = draft ?? value;

  // one write at a time: a change made while one is out goes after it, computed on the revision that one made
  const commit = (next: Bezier) => {
    setDraft(next);
    if (busy.current) { queued.current = next; return; }
    if (JSON.stringify(next) === saved) return;
    busy.current = true;
    void latest.current(next).then((r) => { if (!r) { busy.current = false; queued.current = null; setDraft(null); setRefused((n) => n + 1); } });
  };
  useEffect(() => { // the project shows another curve: a write of ours landed, or an undo or another author changed it
    busy.current = false;
    const next = queued.current;
    queued.current = null;
    if (next && JSON.stringify(next) !== saved) commit(next); else if (dragging.current === null) setDraft(null);
  }, [saved]);

  const at = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [(((e.clientX - r.left) / r.width) * W - PAD) / WIDE, BEZIER_Y[1] - (((e.clientY - r.top) / r.height) * H - PAD) / UNIT] as const;
  };
  // where the drag is lives in the ref: a release can come before the page has drawn the last move
  const drag = (e: PointerEvent<SVGSVGElement>) => {
    const d = dragging.current;
    if (d) setDraft(d.to = moved(d.to ?? curve, d.handle, ...at(e)));
  };
  const release = () => { const to = dragging.current?.to; dragging.current = null; if (to) commit(to); }; // a press with no move writes nothing
  const cancel = () => { dragging.current = null; setDraft(null); };
  const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  const nudge = (e: KeyboardEvent, handle: 0 | 1) => {
    const d = arrows[e.key];
    if (!d || disabled) return;
    e.preventDefault(); e.stopPropagation(); // the arrows are the editor's own here, not the playhead's
    const step = e.shiftKey ? 0.1 : 0.01;
    setDraft(moved(curve, handle, curve[2 * handle] + d[0] * step, curve[2 * handle + 1] + d[1] * step));
  };
  const path = Array.from({ length: 101 }, (_, i) => `${i ? "L" : "M"}${X(i / 100).toFixed(1)} ${Y(ease(curve, i / 100)).toFixed(1)}`).join("");
  return (
    <div className="curve">
      <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label={t("curve")} onPointerMove={drag} onPointerUp={release} onPointerCancel={cancel}>
        <rect className="curvebox" x={X(0)} y={Y(1)} width={WIDE} height={UNIT} />
        <line className="curvearm" x1={X(0)} y1={Y(0)} x2={X(curve[0])} y2={Y(curve[1])} />
        <line className="curvearm" x1={X(1)} y1={Y(1)} x2={X(curve[2])} y2={Y(curve[3])} />
        <path className="curveline" d={path} />
        {([0, 1] as const).map((h) => (
          <circle key={h} className="curvehandle" data-handle={h + 1} cx={X(curve[2 * h])} cy={Y(curve[2 * h + 1])} r={9} tabIndex={disabled ? -1 : 0} role="slider"
            aria-label={t("curveHandle", h + 1)} aria-valuemin={0} aria-valuemax={1} aria-valuenow={curve[2 * h]} aria-valuetext={`x ${curve[2 * h]}, y ${curve[2 * h + 1]}`} aria-disabled={disabled}
            onPointerDown={(e) => { if (disabled) return; e.preventDefault(); e.currentTarget.focus(); e.currentTarget.ownerSVGElement!.setPointerCapture(e.pointerId); dragging.current = { handle: h, to: null }; }}
            onKeyDown={(e) => nudge(e, h)} onKeyUp={(e) => { if (arrows[e.key] && draft) commit(draft); }} />
        ))}
      </svg>
      <div className="curvenums">
        {NAMES.map((n, i) => (
          <label key={n}>{n}
            <Num key={`${curve[i]}:${refused}`} data-curve={n} step={0.05} defaultValue={curve[i]} disabled={disabled} onKeyDown={blurOnEnter}
              onBlur={(e) => { const v = e.currentTarget.valueAsNumber; if (Number.isFinite(v) && v !== curve[i]) { const next = curve.slice() as Bezier; next[i] = v; commit(next); } }} />
          </label>
        ))}
      </div>
    </div>
  );
}
