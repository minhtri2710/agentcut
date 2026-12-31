// Make shorts from a long video (shorts.ts), opened from the Moments view: suggest stretches of one source video, read and play each, choose some, edit
// title and times, and have each made as its own project. Kept here, not in the dialog: closing it leaves a running job and what it made.
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { api } from "./api.ts";
import type { Note } from "../notes.ts";
import { getLang, t } from "./i18n.ts";
import { cancelTask, onJobOf, settle } from "./jobs.ts";
import { Num, numOf } from "./kit.tsx";
import { changed, st, useChannel } from "./state.ts";
import { LIB } from "./tables.ts";
import { task } from "./tasks.ts";
import { errText } from "./text.ts";
import type { ApiError, Dict, Job } from "./types.ts";

interface Row { key: number; on: boolean; title: string; start: number | null; end: number | null; c: Dict }
/** a sentence the server sent, in the page's language */
export const say = (n: Note) => t(`n_${n.code}`, ...n.args);
/** server text that has no code: in the Vietnamese page, named as the server's own words */
export const quoted = (text: string) => t("shServerSaid", text);
/** an error of this panel: its code's sentence in Vietnamese; with no code of its own, the server's words named as such */
export function shErr(e: ApiError): string {
  if (getLang() === "en" || !e.code) return errText(e);
  return e.note ? `[${e.code}] ${say(e.note)}` : quoted(errText(e));
}

/** why it ranks where it does, in the page's language: made from the measures, as the English reasons are */
function measured(c: Dict) {
  const s = c.signals as { words_per_second: number; picture_quality: number | null; dead_air: number; opens: "question" | "number" | null; start_in_pause: boolean; end_in_pause: boolean };
  return [t("shSentences", c.sentences as number), t("shPace", s.words_per_second), ...(s.opens ? [t(s.opens === "question" ? "shQuestion" : "shNumber")] : []),
    ...(s.start_in_pause && s.end_in_pause ? [t("shClean")] : []), ...(s.picture_quality === null ? [] : [t("shQuality", s.picture_quality)]),
    ...(s.dead_air > 0 ? [t("shDead", Math.round(s.dead_air * 100))] : [])];
}

interface Made { status: string; output: string; command: string; shorts: Dict[]; failed: Dict[]; unfinished: string[]; error?: ApiError }

const view = {
  open: false, asset: "", min: 15 as number | null, max: 60 as number | null, captions: "tiktok",
  finding: false, found: null as Dict | null, rows: [] as Row[], error: null as ApiError | null, playing: null as number | null,
  indexJob: null as string | null, skipped: "",
  job: null as string | null, progress: 0, output: "", command: "", made: null as Made | null,
  opening: "" as string, link: null as { folder: string; url: string } | null,
};
export function openShorts() { view.open = true; changed(); }
const close = () => { view.open = false; view.playing = null; changed(); };
const videos = () => (st.S ? Object.entries(st.S.timeline.assets).filter(([, a]) => a.kind === "video").map(([id, a]) => ({ value: id, label: (a.path ?? "").split(/[\\/]/).pop() || id })) : []);
const chosenAsset = () => { const v = videos(); return v.some((x) => x.value === view.asset) ? view.asset : (v[0]?.value ?? ""); };
const failed = (e: ApiError) => { view.error = e; changed(); };

function suggest() {
  const asset = chosenAsset();
  view.finding = true; view.error = null; view.playing = null; changed();
  api("/api/shorts/suggest", { asset, ...(view.min === null ? {} : { min: view.min }), ...(view.max === null ? {} : { max: view.max }) }).then((r) => {
    view.asset = asset; view.found = r;
    view.rows = (r.candidates as Dict[]).map((c, i) => ({ key: i, on: false, title: "", start: c.start as number, end: c.end as number, c }));
  }, (e: ApiError) => { view.found = null; view.rows = []; failed(e); }).finally(() => { view.finding = false; changed(); });
}
function index() {
  view.error = null; view.skipped = "";
  view.asset = chosenAsset();
  api("/api/moments/index", { words: true, assets: [view.asset] }).then((j) => { view.indexJob = j.id as string; settle(j as Job); changed(); }, failed);
}
function make() {
  const picks = view.rows.filter((r) => r.on).map((r) => ({ start: r.start ?? "", end: r.end ?? "", title: r.title.trim() || (r.c.opening as string) }));
  view.error = null; view.made = null; view.link = null; changed();
  api("/api/shorts/make", { asset: view.asset, picks, captions: view.captions }).then((j) => {
    view.job = j.id as string; view.progress = 0; view.output = j.output as string; view.command = j.command as string;
    settle(j as Job); changed();
  }, failed);
}
onJobOf((j) => {
  if (j.id === view.indexJob) {
    if (j.status !== "running") {
      view.indexJob = null;
      const words = (j.result?.words ?? {}) as { skipped?: string; failed?: { error: string }[] };
      view.skipped = words.skipped || (words.failed ?? []).map((x) => x.error).join("; ");
      if (j.status === "done") suggest(); else failed(j.error!);
    }
  } else if (j.id === view.job) {
    view.progress = j.progress;
    if (j.status !== "running") {
      // a cancel or a total failure ends in an error that lists what was finished and what was not
      const r = (j.result ?? j.error ?? {}) as Dict;
      view.job = null;
      view.made = { status: j.status, output: view.output, command: view.command, shorts: (r.shorts ?? []) as Dict[], failed: (r.failed ?? []) as Dict[], unfinished: (r.unfinished ?? []) as string[], error: j.error };
    }
    changed();
  }
  return false; // the task center shows it too
});

const FRAMING = { source: "shFrameSource", follow: "shFrameFollow", blur: "shFrameBlur" } as const;

/** the short's editor in a new tab; the tab is opened in the click itself, so it is not blocked as a pop-up, and a link is shown if it is */
function openShort(folder: string) {
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  view.opening = folder; view.link = null; view.error = null; changed();
  api("/api/shorts/open", { folder }).then((r) => {
    if (tab) tab.location.href = r.url as string; else view.link = { folder, url: r.url as string };
  }, (e: ApiError) => { tab?.close(); failed(e); }).finally(() => { view.opening = ""; changed(); });
}

function Candidate({ r, n }: { r: Row; n: number }) {
  const c = r.c, start = r.start ?? 0, end = r.end ?? 0, asset = encodeURIComponent(view.asset), warnings = c.warnings as Note[];
  const set = (x: Partial<Row>) => { Object.assign(r, x); if (view.playing === r.key && (x.start !== undefined || x.end !== undefined)) view.playing = null; changed(); };
  return (
    <fieldset className={"short" + (r.on ? " on" : "")} data-rank={n}>
      <legend><CheckboxInput className="shpick" size="sm" label={t("shStretch", n, (end - start).toFixed(1))} value={r.on} onChange={(on: boolean) => set({ on })} /></legend>
      <div className="shbody">
        {view.playing === r.key
          ? <video className="shvideo" src={"/media/" + asset + "#t=" + start.toFixed(3) + "," + end.toFixed(3)} controls autoPlay playsInline aria-label={t("shPlayingOf", n)}
              onError={() => { view.playing = null; failed({ message: t("shNoPlay") }); }} />
          : <img className="shthumb" src={"/api/thumb/" + asset + "?t=" + (start + Math.min(1, Math.max(0, end - start) / 2)).toFixed(2) + "&placeholder"} alt="" loading="lazy" />}
        <div className="shtext">
          <p className="shwords">{c.text as string}</p>
          <div className="mut shreasons">{measured(c).join(" · ")}</div>
          {warnings.length > 0 && <div className="shwarn">{warnings.map(say).join(" · ")}</div>}
        </div>
      </div>
      <div className="shfields">
        <div className="shtitle"><TextInput size="sm" label={t("shTitle")} placeholder={c.opening as string} value={r.title} onChange={(title) => set({ title })} width="100%" /></div>
        <label className="nfield">{t("shStart")}<Num className="pnum mono shstart" min={0} step="any" value={r.start ?? ""} onChange={(e) => set({ start: numOf(e.currentTarget) })} /></label>
        <label className="nfield">{t("shEnd")}<Num className="pnum mono shend" min={0} step="any" value={r.end ?? ""} onChange={(e) => set({ end: numOf(e.currentTarget) })} /></label>
        <Button size="sm" className="shplay" label={view.playing === r.key ? t("stop") : t("play")} onClick={() => { view.playing = view.playing === r.key ? null : r.key; changed(); }} />
      </div>
    </fieldset>
  );
}

// stable, so it runs once when the results appear: they are below the list
const show = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

function Results({ m }: { m: Made }) {
  return (
    <section id="shmade" aria-label={t("shMadeHead")} ref={show}>
      <b role="status">{m.status === "cancelled" ? t("shCancelled", m.shorts.length, m.unfinished.length) : t("shDone", m.shorts.length, m.failed.length)}</b>
      {m.error && m.status !== "cancelled" && !m.failed.length && <div className="shwarn">{shErr(m.error)}</div>}
      <ul>
        {m.shorts.map((s) => {
          const framing = s.framing as { mode: string; why: Note }, captions = s.captions as { words?: number; off?: Note; place?: Dict; unchecked?: Note }, used = s.used as { start: number; end: number };
          return (
            <li key={s.folder as string} className="shresult">
              <div className="row"><b>{s.title as string}</b><span className="grow" /><span className="mono mut">{used.start.toFixed(2)}–{used.end.toFixed(2)}</span>
                <Button size="sm" className="shopen" label={t("shOpen")} isLoading={view.opening === s.folder} onClick={() => openShort(s.folder as string)} /></div>
              <div className="mut">{[t(FRAMING[framing.mode as keyof typeof FRAMING]) + ": " + say(framing.why), captions.off ? say(captions.off) : t("shCaptioned", captions.words!), ...(captions.place ? [t("shPlaced")] : []), ...(captions.unchecked ? [t("shUnchecked", say(captions.unchecked))] : [])].join(" · ")}</div>
              {(s.warnings as Note[]).length > 0 && <div className="shwarn">{(s.warnings as Note[]).map(say).join(" · ")}</div>}
              {view.link?.folder === s.folder && <a className="shlink" href={view.link!.url} target="_blank" rel="noreferrer">{view.link!.url}</a>}
            </li>
          );
        })}
        {m.failed.map((f, i) => <li key={"failed" + i} className="shfailed">{(f.title as string) + ": " + shErr(f.error as ApiError)}</li>)}
        {m.unfinished.map((title, i) => <li key={"left" + i} className="mut">{t("shNotMade", title)}</li>)}
      </ul>
      {m.shorts.length > 0 && <>
        <div className="mut">{t("shFolder")}</div>
        <code className="shpath">{m.output}</code>
        <div className="mut">{t("shCommand")}</div>
        <code className="shpath" id="shcommand">{m.command}</code>
      </>}
    </section>
  );
}

export function ShortsDialog() {
  useChannel("jobs"); // the progress of the job and of the index
  const list = videos(), asset = chosenAsset(), n = view.rows.filter((r) => r.on).length;
  const needsIndex = view.error?.code === "not_indexed" || view.error?.code === "no_transcript";
  const indexing = view.indexJob === null ? null : task(view.indexJob);
  const warnings = (view.found?.warnings ?? []) as Note[];
  return (
    <Dialog id="shorts" isOpen={view.open} onOpenChange={(o) => { if (!o) close(); }} purpose="form" width={720} maxHeight="90vh">
      <DialogHeader title={t("shDialog")} onOpenChange={(o) => { if (!o) close(); }} />
      <div className="shform">
        <div className="mut">{t("shNote")}</div>
        {!list.length ? <div>{t("shNoVideo")}</div> : (
          <form className="shfind" onSubmit={(e) => { e.preventDefault(); suggest(); }}>
            <Selector id="shasset" size="sm" label={t("shSource")} value={asset} options={list} onChange={(v) => { view.asset = v!; view.found = null; view.rows = []; view.error = null; view.playing = null; changed(); }} width="100%" />
            <label className="nfield">{t("shMin")}<Num id="shmin" min={1} step="any" value={view.min ?? ""} onChange={(e) => { view.min = numOf(e.currentTarget); changed(); }} /></label>
            <label className="nfield">{t("shMax")}<Num id="shmax" min={1} step="any" value={view.max ?? ""} onChange={(e) => { view.max = numOf(e.currentTarget); changed(); }} /></label>
            <Button type="submit" size="sm" id="shfind" variant={view.rows.length ? "secondary" : "primary"} label={t("shSuggest")} isLoading={view.finding} isDisabled={view.indexJob !== null} />
          </form>
        )}
        {view.error && <div id="sherror" role="alert"><Banner status="error" title={shErr(view.error)} collapsible={false} /></div>}
        {view.skipped && <div className="shwarn" id="shskipped">{quoted(view.skipped)}</div>}
        {needsIndex && view.indexJob === null && <div><Button size="sm" id="shindex" label={t("shIndex")} onClick={index} /></div>}
        {view.indexJob !== null && <ProgressBar label={t("momIndexing")} max={1} value={indexing?.progress ?? 0} hasValueLabel />}
        {warnings.map((w) => <div key={w.message} className="shwarn">{say(w)}</div>)}
        {view.rows.length > 0 && <>
          <div id="shlist">{view.rows.map((r, i) => <Candidate key={r.key} r={r} n={i + 1} />)}</div>
          <div className="shmake">
            <Selector id="shcaptions" size="sm" label={t("shCaptions")} value={view.captions} onChange={(v) => { view.captions = v!; changed(); }}
              options={[{ value: "off", label: t("shCaptionsOff") }, ...LIB.caption.map((x) => ({ value: x, label: x }))]} />
            <span className="grow" />
            <Button id="shgo" variant="primary" label={t("shMake", n)} isDisabled={!n || view.job !== null} onClick={make} />
          </div>
        </>}
        {view.job !== null && <div id="shprog" className="row">
          <div className="grow"><ProgressBar label={t("taskShorts")} max={1} value={view.progress} hasValueLabel /></div>
          <Button size="sm" id="shcancel" label={t("cancel")} isDisabled={!!task(view.job)?.cancelling} onClick={() => cancelTask(view.job!)} />
        </div>}
        {view.made && <Results m={view.made} />}
      </div>
    </Dialog>
  );
}
