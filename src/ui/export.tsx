import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { Download, ExternalLink } from "lucide-react";
import { t } from "./i18n.ts";
import { startPackage, startRender } from "./jobs.ts";
import { ico, Num, numOf } from "./kit.tsx";
import { changed, st, useChannel } from "./state.ts";
import { OUT } from "./tables.ts";
import type { Dict } from "./types.ts";
import { seek } from "./viewer.tsx";
import { stopPlay } from "./jobs.ts";


const megabytes = (bytes: number) => Math.max(1, Math.round(bytes / 1e6));

export function openExport() { st.exporting = true; changed(); }
const close = () => { st.exporting = false; changed(); };

/** the dialog's fields as the render request: only what was set (an empty range field is the timeline's start or end) */
function request(f: { format: string; codec: string; quality: string; from: number | null; to: number | null; subs: boolean }): Dict {
  const opts: Dict = { format: f.format, quality: f.quality };
  if (f.format === ".mp4") opts.codec = f.codec;
  if (f.from !== null) opts.start = f.from;
  if (f.to !== null) opts.end = f.to;
  if (OUT.subtitled.includes(f.format) && f.subs) opts.subtitles = true;
  return opts;
}

export function ExportDialog() {
  const [format, setFormat] = useState(".mp4"), [codec, setCodec] = useState(OUT.mp4Codecs[0]), [quality, setQuality] = useState("standard");
  const [from, setFrom] = useState<number | null>(null), [to, setTo] = useState<number | null>(null), [subs, setSubs] = useState(false);
  // opened with an in or out mark set (I, O): the range is the marks' (an unset one is the timeline's start or end); opened after the marks were cleared, a range
  // taken from them goes too, and one typed here stays
  const [marked, setMarked] = useState(false);
  useEffect(() => {
    if (!st.exporting) return;
    const { a, b } = st.range, has = a !== null || b !== null;
    if (has || marked) { setFrom(a); setTo(b); setMarked(has); }
  }, [st.exporting]);
  const handoff = OUT.handoff.includes(format), [bake, setBake] = useState(false);
  // what the baked files would be, asked again when the dialog, the format or the timeline changes; an answer for an earlier question is dropped
  const [estimate, setEstimate] = useState<Dict | null>(null);
  const revision = st.S?.revision;
  useEffect(() => {
    setEstimate(null);
    if (!st.exporting || !handoff || !bake) return;
    let live = true;
    api("/api/handoff", { format, bake: true, dry_run: true }).then((r) => { if (live) setEstimate(r as Dict); }, (e) => { if (live) setEstimate({ error: e.message }); });
    return () => { live = false; };
  }, [st.exporting, format, bake, revision]);
  const name = (x: string) => (x === "fcpxml" ? "FCPXML (Final Cut Pro)" : x === "otio" ? "OTIO (DaVinci Resolve, Premiere)" : x.slice(1));
  return (
    <Dialog id="export" isOpen={st.exporting} onOpenChange={(o) => { if (!o) close(); }} purpose="form" width={460}>
      <DialogHeader title={t("exportTitle")} onOpenChange={(o) => { if (!o) close(); }} />
      <form className="eform" onSubmit={(e) => { e.preventDefault(); close(); startRender(handoff ? { format, bake } : request({ format, codec, quality, from, to, subs })); }}>
        <Selector id="eformat" label={t("format")} value={format} onChange={(x) => setFormat(x!)} options={[...OUT.formats, ...OUT.handoff].map((x) => ({ value: x, label: name(x) }))} />
        {handoff ? <>
          <CheckboxInput id="ebake" label={t("bake")} value={bake} onChange={setBake} />
          <div className="mut">{t(bake ? "bakeOn" : "bakeOff")}</div>
          {bake && <div id="ebake-estimate" className="mut" role="status">{!estimate ? t("bakeEstimating") : estimate.error ? estimate.error
            : estimate.estimate.files ? t("bakeEstimate", estimate.estimate.files, megabytes(estimate.estimate.bytes), estimate.estimate.seconds) : t("bakeNothing")}</div>}
        </> : <><div className="row2">
          <Selector id="ecodec" label={t("codec")} value={codec} isDisabled={format !== ".mp4"} onChange={(x) => setCodec(x!)} options={OUT.mp4Codecs} />
          <Selector id="equality" label={t("quality")} value={quality} onChange={(x) => setQuality(x!)} options={OUT.qualities} />
        </div>
        <div className="row2">
          <label className="nfield">{t("from")}<Num id="efrom" min={0} step="any" placeholder="0" value={from ?? ""} onChange={(e) => setFrom(numOf(e.currentTarget))} /></label>
          <label className="nfield">{t("to")}<Num id="eto" min={0} step="any" placeholder={st.S ? st.S.duration.toFixed(2) : ""} value={to ?? ""} onChange={(e) => setTo(numOf(e.currentTarget))} /></label>
        </div>
        <CheckboxInput id="esubs" label={t("subtitles")} value={subs} isDisabled={!OUT.subtitled.includes(format)} onChange={setSubs} />
        </>}
        <div className="dactions">
          <Button id="epkg" label={t("pkgBtn")} tooltip={t("pkgTitle")} onClick={() => { close(); startPackage(); }} />
          <span className="grow" />
          <Button label={t("cancel")} onClick={close} />
          <Button id="ego" type="submit" variant="primary" icon={ico(Download)} label={t("exportGo")} />
        </div>
      </form>
    </Dialog>
  );
}

/** a hand-off's result: the file, the media baked beside it, and what the editor still has to know */
function Handoff({ r, url }: { r: Dict; url: string }) {
  const name = String(r.output).split(/[\\/]/).pop()!;
  const list = (title: string, items: Dict[]) => items.length > 0 && (
    <details><summary>{title} ({items.length})</summary>{items.map((x, i) => <div key={i}>{x.id}: {x.reason}</div>)}</details>
  );
  return (
    <div id="out" className="isec">
      <div id="handoff" className="outfile">
        <div>{t("output", "renders/" + name)}</div>
        {r.media
          ? <div>{t("handoffMedia", r.baked.length, "renders/" + String(r.media).split(/[\\/]/).pop()!)}</div>
          : <a href={url} download={name}>{ico(Download)} {t("downloadFile", String(r.format).toUpperCase())}</a>}
        {list(t("handoffSkipped"), r.skipped)}
        {list(t("handoffApproximated"), r.approximated)}
      </div>
    </div>
  );
}

/** a render's result: the file, its facts, the QA of the written file (issues with a time seek there) and the contact sheet */
export function Out() {
  useChannel("jobs"); // the progress bar follows the render
  const o = st.out, r = o && o.result, qa = r && r.qa;
  const [viewing, setViewing] = useState(false);
  if (!o) return <div id="out" />;
  if (r?.format && OUT.handoff.includes(r.format)) return <Handoff r={r} url={o.url!} />;
  const coverage = o.coverage ?? r;
  const name = r ? String(r.output).split(/[\\/]/).pop()! : "";
  const ext = name.slice(name.lastIndexOf(".")); // the page names its renders (Project.defaultOutput): the extension is lower-case
  const mp4 = OUT.playable.includes(ext) ? o.url : undefined;
  const playable = mp4 && (r?.codec !== "hevc" || !!document.createElement("video").canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'));
  return (
    <div id="out" className="isec">
      {o.progress !== undefined && <ProgressBar id="prog" label={t("render")} max={1} value={o.progress} hasValueLabel />}
      {r && (
        <div className="outfile">
          {mp4 ? <>
            <div>{t("output", name)}</div>
            <div className="row wrap">
              {playable && <Button id="view-output" size="sm" label={t("viewInEditor")} isDisabled={!!st.play} onClick={() => { stopPlay(); setViewing(true); }} />}
              <a href={mp4} download={name}>{ico(Download)} {t("downloadFile", ext.slice(1).toUpperCase())}</a>
            </div>
            {!playable && <div className="mut">{t("hevcPlaybackUnsupported")}</div>}
            <Dialog id="render-player" isOpen={viewing} width={640} onOpenChange={(open) => { if (!open) setViewing(false); }}>
              <DialogHeader title={name} onOpenChange={(open) => { if (!open) setViewing(false); }} />
              {/* the render's own shape, so the dialog is its full size before the metadata arrives and Close does not move from under the pointer */}
              {viewing && <video id="render-video" src={mp4} controls playsInline preload="metadata" aria-label={name} style={{ aspectRatio: r.width + " / " + r.height }} />}
            </Dialog>
          </> : <a href={o.url} target="_blank" rel="noreferrer">{ico(ExternalLink)} {t("output", name)}</a>}
          <div className="mut">{[r.duration !== undefined && r.duration + " s", r.width && r.width + "x" + r.height, r.loudness && r.loudness.integrated_lufs + " LUFS"].filter(Boolean).join(", ")
            + (r.warnings && r.warnings.length ? " · " + r.warnings.join("; ") : "")}</div>
        </div>
      )}
      {qa && (qa.ok ? <div id="qa" className="qaok"><Banner status="success" title={t("qaOk")} collapsible={false} /></div> : (
        <ul id="qa">
          {qa.issues.map((i: Dict, n: number) => (
            <li key={n}>{"[" + i.type + "] " + i.message + " "}{i.t !== undefined && <Button size="sm" variant="ghost" label={t("seekTo", i.t.toFixed(2))} onClick={() => seek(i.t)} />}</li>
          ))}
        </ul>
      ))}
      {r && r.qa_error && <div className="mut">{r.qa_error}</div>}
      {coverage?.uncovered?.length > 0 && <div>{t("sheetMiss")}: {coverage!.uncovered.map((x: Dict) =>
        x.id + " (" + t(x.reason === "transition" ? "sheetBlend" : x.reason === "text" ? "sheetText" : "sheetShot") + ")").join(", ")}</div>}
      {coverage?.tiles && <details><summary>{t("sheetMap")}</summary>
        {coverage.tiles.map((x: Dict, i: number) => <div key={i}>{i + 1} · {x.t.toFixed(2)}s: {x.clips.join(", ")}</div>)}
      </details>}
      {o.sheet && <img src={o.sheet} title={t("openFull")} alt="" onClick={() => { window.open(o.sheet); }} />}
    </div>
  );
}
