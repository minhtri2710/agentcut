// The region picker of match_color: the clip to change and the reference side by side, each as the op measures it (/api/match-picture) at a moment the
// person chooses, with a box they draw or place with the keys. Apply is one match_color with region, to_region, times and to_times, at the revision the
// pictures were read at.
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { Slider } from "@astryxdesign/core/Slider";
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { droppedNote } from "./messages.ts";
import { changed, findClip, S, st, V } from "./state.ts";
import { errText } from "./text.ts";
import { dur, start } from "./time.ts";
import type { ApiError, Clip, Dict } from "./types.ts";
import { keyRegion, regionOf } from "./viewer.tsx";

type Region = [number, number, number, number];
type Answer = { status: "success" | "warning" | "error"; text: string };

export const pictureClips = () => V().tracks.flatMap((tr) => tr.clips).filter((c) => c.type === "video" || c.type === "image");

/** the box as the op reads it: percent of the picture, two decimals, never past an edge by rounding */
const percent = ([x, y, w, h]: Region) => {
  const n = (v: number) => Math.round(v * 10000), X = n(x), Y = n(y);
  return [X, Y, Math.min(n(w), 10000 - X), Math.min(n(h), 10000 - Y)].map((v) => v / 100 + "%");
};

/** a refusal in the page's words; what has none is shown as the message box would */
const refusal = (e: ApiError) => (e.reason ? t(`matchWhy_${e.reason}`, e.clip ?? "") : e.code === "conflict" ? t("mpStale") : errText(e));

type Picture = { id: string; key: string; url?: string; error?: ApiError };
/** clip id's picture at timeline time `time` of `revision`; while the next one is on its way the last one of the same clip stays */
function usePicture(id: string, time: number, revision: number): Picture | null {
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

/** one side: the moment in the clip, the box and its picture */
function useSide(c: Clip | null, revision: number) {
  const fps = S().timeline.settings.fps, from = c ? start(c) : 0, long = c ? dur(c) : 0;
  const last = Math.max(0, Math.ceil(long * fps - 1e-6) - 1) / fps;
  const first = () => { const at = st.t - from; return Math.floor((at >= 0 && at < long ? at : long / 2) * fps + 1e-6) / fps; };
  const fresh = () => ({ id: c?.id ?? "", local: first(), box: [0.35, 0.35, 0.3, 0.3] as Region, chosen: false });
  const [own, setOwn] = useState(fresh);
  const now = own.id === (c?.id ?? "") ? own : fresh();
  if (now !== own) setOwn(now);
  const local = Math.min(now.local, last), time = Math.max(from, +(from + local).toFixed(4)); // rounded, but never to before the clip's start
  const pic = usePicture(c?.id ?? "", time, revision);
  return {
    c, local, last, time, pic, box: now.box, chosen: now.chosen, still: c?.type === "image" || !!c?.freeze,
    ready: !!pic?.url && !!pic.key,
    setLocal: (v: number) => setOwn((o) => ({ ...o, local: v })),
    setBox: (box: Region) => setOwn((o) => ({ ...o, box, chosen: true })),
  };
}
type Side = ReturnType<typeof useSide>;

function Pane({ side, role, title, onChange }: { side: Side; role: "change" | "ref"; title: string; onChange: () => void }) {
  const [drag, setDrag] = useState<{ box: DOMRect; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const c = side.c!, path = String(S().timeline.assets[c.asset as string]?.path ?? "");
  const pick = (r: Region) => { side.setBox(r); onChange(); };
  const shown = drag ? regionOf(drag.box, drag.x0, drag.y0, drag.x1, drag.y1) : side.box;
  const at = (i: number) => shown[i] * 100 + "%";
  return (
    <figure className="mpane" data-side={role}>
      <figcaption><b>{title}</b> <span className="mut">{path.split(/[\\/]/).pop()}</span></figcaption>
      <div className="mpic">
        {side.pic?.url && (
          <div className={"mwrap" + (side.ready ? "" : " old")} tabIndex={0} role="application" aria-label={t("mpArea", c.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(side.box); }
              else if (/^Arrow/.test(e.key)) { e.preventDefault(); e.stopPropagation(); pick(keyRegion(side.box, e.key, e.shiftKey)); }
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
            <img src={side.pic.url} alt={title} draggable={false} />
            <div className={"vbox mbox" + (side.chosen || drag ? "" : " unset")} style={{ left: at(0), top: at(1), width: at(2), height: at(3) }} />
          </div>
        )}
        {!side.ready && !side.pic?.error && <span className="mut mwait" role="status">{t("mpLoading")}</span>}
      </div>
      {side.pic?.error && side.pic.key && <div className="merror" role="alert"><Banner status="error" title={refusal(side.pic.error)} collapsible={false} /></div>}
      {!side.still && (
        <div className="mmoment">
          <Slider label={t("mpMoment", c.id)} isLabelHidden valueDisplay="none" min={0} max={side.last} step={1 / S().timeline.settings.fps} value={side.local}
            onChange={(v: number) => { side.setLocal(v); onChange(); }} />
          <span className="mono mut">{t("mpAt", side.time.toFixed(2))}</span>
        </div>
      )}
      <div className="mut mstate">{side.chosen ? t("mpBoxSet") : t("mpBoxNone")}</div>
    </figure>
  );
}

function Picker({ id, close, busy, setBusy }: { id: string; close: () => void; busy: boolean; setBusy: (b: boolean) => void }) {
  const clip = findClip(id), others = pictureClips().filter((c) => c.id !== id);
  const [to, setTo] = useState(() => { // the picture clip that starts nearest to this one
    const near = (c: Clip) => Math.abs(start(c) - (clip ? start(clip) : 0));
    return others.slice().sort((a, b) => near(a) - near(b))[0]?.id ?? "";
  });
  const [seen, setSeen] = useState(S().revision);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const ref = others.find((c) => c.id === to) ?? null;
  const a = useSide(clip, seen), b = useSide(ref, seen);
  const stale = !busy && S().revision > seen;
  const clear = () => setAnswer(null);
  const apply = () => {
    setBusy(true); setAnswer(null);
    const op = { op: "match_color", id, to, region: percent(a.box), to_region: percent(b.box), times: [a.time], to_times: [b.time] };
    api("/api/ops", { ops: [op], label: "match colour " + id, revision: seen }).then((r: Dict) => {
      const res = r.results[0] as Dict;
      const held = res.at_limit.length ? " " + t("matchPartsHeld", res.at_limit.map((k: string) => t(k === "exposure" ? "cExposure" : k === "tint" ? "cTint" : "cTemperature")).join(", ")) : "";
      setAnswer({ status: !res.changed || res.confidence === "low" ? "warning" : "success", text: t(!res.changed ? "matchPartsNone" : res.confidence === "low" ? "matchPartsLow" : "matchPartsOk") + held + droppedNote(r) });
      setSeen(r.revision); setBusy(false);
    }, (e: ApiError) => { setAnswer({ status: "error", text: refusal(e) }); setBusy(false); });
  };
  return (
    <div className="eform">
      <div className="mut">{t("mpNote")}</div>
      {!clip || !ref ? <div role="alert"><Banner status="warning" title={t("mpGone")} collapsible={false} /></div> : (
        <>
          <div className="mref"><span>{t("pMatch")}</span>
            <Selector label={t("pMatch")} isLabelHidden size="sm" value={to} options={others.map((c) => c.id)} isDisabled={busy} onChange={(x) => { if (x) { setTo(x); clear(); } }} />
          </div>
          <div className="mpanes">
            <Pane side={a} role="change" title={t("mpChange", id)} onChange={clear} />
            <Pane side={b} role="ref" title={t("mpRef", to)} onChange={clear} />
          </div>
        </>
      )}
      {stale && (
        <div id="mstale" role="alert">
          <Banner status="warning" title={t("mpStale")} collapsible={false} />
          <Button id="mreload" size="sm" label={t("mpReload")} onClick={() => { setSeen(S().revision); clear(); }} />
        </div>
      )}
      {answer && !stale && <div id="manswer" role={answer.status === "success" ? "status" : "alert"}><Banner status={answer.status} title={answer.text} collapsible={false} /></div>}
      <div className="dactions">
        <Button id="mclose" label={t("mpClose")} isDisabled={busy} onClick={close} />
        <Button id="mapply" variant="primary" label={t(busy ? "matchRunning" : "mpApply")} isDisabled={busy || stale || !a.ready || !b.ready || !a.chosen || !b.chosen} onClick={apply} />
      </div>
    </div>
  );
}

export function MatchDialog() {
  const id = st.match;
  const [busy, setBusy] = useState(false); // a match on its way: closing would not stop it, so the dialog stays until it is answered
  const close = () => { if (!busy) { st.match = null; changed(); } };
  const open = (o: boolean) => { if (!o) close(); };
  return (
    <Dialog id="match" isOpen={!!id} onOpenChange={open} purpose="form" width={920}>
      {id && <DialogHeader title={t("mpTitle")} onOpenChange={open} />}
      {id && <Picker key={id} id={id} close={close} busy={busy} setBusy={setBusy} />}
    </Dialog>
  );
}
