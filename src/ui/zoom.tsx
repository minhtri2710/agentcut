// Zooms on a video or image clip (op add_zoom): the suggestions for a screen recording (/api/zoom-suggest, which changes nothing) and zooms drawn by hand,
// each one kept or dropped, its part and timing corrected and looked at (/api/ops-frame) before the kept ones are applied as one batch, one undo step, at the
// revision they were read at.
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { type Key, t } from "./i18n.ts";
import { droppedNote, show } from "./messages.ts";
import { percent, PickBox, type Region, usePicture } from "./pick.tsx";
import { changed, findClip, S, st } from "./state.ts";
import { errText } from "./text.ts";
import { dur, start as startOf } from "./time.ts";
import type { ApiError, Clip, Dict } from "./types.ts";

type Row = { key: number; on: boolean; start: string; end: string; region: Region; reason?: string };
/** how long a zoom drawn by hand lasts */
const HAND = 4;

const refusal = (e: ApiError) => (e.code === "zoom_conflict" ? t("zmConflict") : e.code === "conflict" ? t("zmStale") : errText(e));
/** to the millisecond: add_zoom takes a time up to 1 ms past the clip, so a coarser rounding can put a zoom that ends with the clip outside it */
const round = (x: number) => +x.toFixed(3);

function Editor({ c, row, seen, set }: { c: Clip; row: Row; seen: number; set: (patch: Partial<Row>) => void }) {
  const from = startOf(c), long = dur(c), fps = S().timeline.settings.fps;
  const middle = (Number(row.start) + Number(row.end)) / 2;
  const time = +Math.min(from + long - 1 / fps, Math.max(from, Number.isFinite(middle) ? middle : from)).toFixed(4);
  const pic = usePicture(c.id, time, seen);
  const number = (k: "start" | "end", label: Key) => (
    <label className="zmnum"><span>{t(label)}</span>
      <input id={"zm" + k} type="number" step="0.1" min={round(from)} max={round(from + long)} value={row[k]} onChange={(e) => set({ [k]: e.target.value })} />
    </label>
  );
  return (
    <div className="zmedit">
      <div className="mpic">
        {pic?.url && <PickBox url={pic.url} old={!pic.key} alt={t("zmPicture")} area={c.id} box={row.region} unset={false} pick={(region) => set({ region })} />}
        {!pic?.url && !pic?.error && <span className="mut mwait" role="status">{t("mpLoading")}</span>}
      </div>
      {pic?.error && <div role="alert"><Banner status="error" title={errText(pic.error)} collapsible={false} /></div>}
      <div className="zmtimes">{number("start", "zmStart")}{number("end", "zmEnd")}</div>
    </div>
  );
}

function Zooms({ id, close, busy, setBusy }: { id: string; close: () => void; busy: boolean; setBusy: (b: boolean) => void }) {
  const clip = findClip(id);
  const next = useRef(0);
  const [seen, setSeen] = useState(S().revision);
  const [asked, setAsked] = useState(0); // "look again" asks anew
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState(-1); // the row being corrected
  const [state, setState] = useState<"looking" | "none" | "found" | "picture">(clip?.type === "video" ? "looking" : "picture");
  const [problem, setProblem] = useState("");
  const [preview, setPreview] = useState<{ url: string; time: number } | null>(null);
  const [drawing, setDrawing] = useState(false);
  const asking = useRef<AbortController | null>(null);
  const stale = !busy && S().revision > seen;
  const forget = () => { asking.current?.abort(); setDrawing(false); setPreview(null); };

  useEffect(() => {
    if (clip?.type !== "video") return;
    let gone = false;
    setState("looking"); setProblem("");
    api("/api/zoom-suggest", { id }).then((r: Dict) => {
      if (gone) return;
      const found = (r.zooms as Dict[]).map((z) => ({ key: next.current++, on: true, start: String(round(z.start as number)), end: String(round(z.end as number)), region: (z.region as string[]).map((v) => parseFloat(v) / 100) as Region, reason: z.reason as string }));
      setSeen(r.revision as number); setRows(found); setOpen(found[0]?.key ?? -1); setState(found.length ? "found" : "none");
    }, (e: ApiError) => { if (!gone) { setState("none"); setProblem(refusal(e)); } });
    return () => { gone = true; };
  }, [asked]);
  useEffect(() => () => asking.current?.abort(), []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview?.url]);

  if (!clip) return <div className="eform"><div role="alert"><Banner status="warning" title={t("zmGone")} collapsible={false} /></div><div className="dactions"><Button id="zmclose" label={t("mpClose")} onClick={close} /></div></div>;

  const set = (key: number, patch: Partial<Row>) => { forget(); setProblem(""); setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r))); };
  const add = () => {
    forget(); setProblem("");
    const from = startOf(clip), end = from + dur(clip), at = Math.max(from, Math.min(st.t, end - HAND)), key = next.current++;
    setRows((all) => [...all, { key, on: true, start: String(round(at)), end: String(round(Math.min(end, at + HAND))), region: [0.3, 0.3, 0.4, 0.4] }]);
    setOpen(key);
  };
  const kept = rows.filter((r) => r.on);
  const ops = () => kept.map((r) => ({ op: "add_zoom", id, region: percent(r.region), start: Number(r.start), end: Number(r.end) }));
  const row = rows.find((r) => r.key === open);
  const look = async () => {
    forget(); setProblem(""); setDrawing(true);
    const ctl = (asking.current = new AbortController()), time = round((Number(row!.start) + Number(row!.end)) / 2);
    try {
      const r = await fetch("/api/ops-frame", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops: ops(), t: time, revision: seen }), signal: ctl.signal });
      if (!r.ok) setProblem(refusal((await r.json()).error));
      else { const blob = await r.blob(); if (!ctl.signal.aborted) setPreview({ url: URL.createObjectURL(blob), time }); }
    } catch (e) { if (!ctl.signal.aborted) setProblem((e as Error).message); }
    if (!ctl.signal.aborted) setDrawing(false);
  };
  const apply = () => {
    forget(); setBusy(true); setProblem("");
    api("/api/ops", { ops: ops(), label: "zoom " + id, revision: seen }).then((r: Dict) => {
      setBusy(false); show("ok", t("zmApplied", r.results.length) + droppedNote(r)); st.zoom = null; changed();
    }, (e: ApiError) => { setProblem(refusal(e)); setBusy(false); });
  };
  return (
    <div className="eform">
      <div className="zmbody">
        <div className="mut">{t("zmNote")}</div>
        {state === "looking" && <div className="mut" role="status">{t("zmLooking")}</div>}
        {state === "none" && !rows.length && !problem && <div id="zmnone" role="status"><Banner status="info" title={t("zmNone")} collapsible={false} /></div>}
        {rows.length > 0 && (
          <ul className="zmlist" aria-label={t("zmList")}>
            {rows.map((r, i) => (
              <li key={r.key} data-open={r.key === open || undefined}>
                <CheckboxInput className="zmkeep" size="sm" label={t("zmKeep", i + 1)} isLabelHidden value={r.on} isDisabled={busy} onChange={(on: boolean) => set(r.key, { on })} />
                <button type="button" className="zmrow" aria-expanded={r.key === open} onClick={() => { forget(); setOpen(r.key === open ? -1 : r.key); }}>
                  <span className="mono">{t("zmSpan", r.start, r.end)}</span> <span>{t(r.reason ? (("zmWhy_" + r.reason) as Key) : "zmByHand")}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {row && <Editor key={row.key} c={clip} row={row} seen={seen} set={(patch) => set(row.key, patch)} />}
        {preview && <figure className="zmpreview"><img src={preview.url} alt={t("zmPreviewAlt", preview.time)} /><figcaption className="mut">{t("zmPreviewAlt", preview.time)}</figcaption></figure>}
        {drawing && <div className="mut" role="status">{t("zmDrawing")}</div>}
        {stale && (
          <div id="zmstale" role="alert">
            <Banner status="warning" title={t("zmStale")} collapsible={false} />
            <Button id="zmreload" size="sm" label={t("zmReload")} onClick={() => { forget(); setSeen(S().revision); setRows([]); setOpen(-1); setProblem(""); setAsked((n) => n + 1); }} />
          </div>
        )}
        {problem && !stale && <div id="zmproblem" role="alert"><Banner status="error" title={problem} collapsible={false} /></div>}
        <div className="zmtools">
          <Button id="zmadd" size="sm" label={t("zmAdd")} isDisabled={busy || stale} onClick={add} />
          <Button id="zmlook" size="sm" label={t("zmPreview")} isDisabled={busy || stale || drawing || !row?.on} onClick={look} />
        </div>
      </div>
      <div className="dactions">
        <Button id="zmclose" label={t("mpClose")} isDisabled={busy} onClick={close} />
        <Button id="zmapply" variant="primary" label={t(busy ? "zmApplying" : "zmApply", kept.length)} isDisabled={busy || stale || !kept.length} onClick={apply} />
      </div>
    </div>
  );
}

export function ZoomDialog() {
  const id = st.zoom;
  const [busy, setBusy] = useState(false); // a batch on its way: closing would not stop it
  const close = () => { if (!busy) { st.zoom = null; changed(); } };
  const open = (o: boolean) => { if (!o) close(); };
  return (
    <Dialog id="zoomdlg" isOpen={!!id} onOpenChange={open} purpose="form" width={720} maxHeight="90vh">
      {id && <DialogHeader title={t("zmTitle")} onOpenChange={open} />}
      {id && <Zooms key={id} id={id} close={close} busy={busy} setBusy={setBusy} />}
    </Dialog>
  );
}
