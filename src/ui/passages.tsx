// Pick passages of a long recording for this timeline (passages.ts), opened from the Moments view: read its speech by numbered sentences, search, hear
// each, choose one or a run of them, title them, order them, and add them all as one undo step at the revision that was read. Nothing changes before
// that. Kept here, not in the dialog: closing it keeps the picks. Unlike shorts.tsx, which ranks stretches and makes new projects, this edits this one.
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useEffect } from "react";
import { api } from "./api.ts";
import type { Note } from "../notes.ts";
import { t } from "./i18n.ts";
import { onJobOf, settle } from "./jobs.ts";
import { fail } from "./messages.ts";
import { quoted, say, shErr } from "./shorts.tsx";
import { changed, st, useChannel } from "./state.ts";
import { task } from "./tasks.ts";
import type { ApiError, Dict, Job } from "./types.ts";

interface Passage { n: number; start: number; end: number; seconds: number; text: string; unmeasured?: string[] }
interface Read { revision: number; transcript: string; passages_total: number; found?: number; passages: Passage[]; next: number | null; warnings?: Note[] }
/** passages first..last as one clip; sentences: theirs, so the card can say and shorten them when their page is gone */
interface Pick { key: number; title: string; reason: string; sentences: Passage[] }
interface Added { clips: number; seconds: number; warnings: (Note & { pick: number })[] }

const PAGE_SIZE = 50;
/** what /api/listen plays at most */
const HEAR_MAX = 30;

const view = {
  open: false, asset: "", of: "", query: "", asked: "", data: null as Read | null, from: 1, back: [] as number[], busy: false, seq: 0,
  error: null as ApiError | null, picks: [] as Pick[], saved: {} as Record<string, { picks: Pick[]; transcript: string }>, transcript: "", revision: 0,
  playing: "" as string, suggested: null as { start: number; end: number }[] | null, suggesting: false, indexJob: null as string | null, skipped: "",
  adding: false, added: null as Added | null, lost: false, live: "", nextKey: 1,
};

const media = () => (st.S ? Object.entries(st.S.timeline.assets).filter(([, a]) => a.kind === "video" || a.kind === "audio").map(([id, a]) => ({ value: id, label: (a.path ?? "").split(/[\\/]/).pop() || id })) : []);
const chosen = () => { const m = media(); return m.some((x) => x.value === view.asset) ? view.asset : (m[0]?.value ?? ""); };
/** a recording and the file it is: another once the asset is pointed elsewhere; "" for none */
const fileOf = (asset: string) => (asset ? asset + "\0" + (st.S?.timeline.assets[asset]?.path ?? "") : "");
const clock = (s: number) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + (s % 60).toFixed(1).padStart(4, "0"); };
const startOf = (p: Pick) => p.sentences[0].start, endOf = (p: Pick) => p.sentences.at(-1)!.end;
const seconds = (p: Pick) => endOf(p) - startOf(p);
const total = () => view.picks.reduce((n, p) => n + seconds(p), 0);

let player: HTMLAudioElement | null = null;
function stop() { player?.pause(); player = null; view.playing = ""; }
function hear(what: string, start: number, end: number) {
  const was = view.playing === what;
  stop();
  if (!was) {
    const a = new Audio("/api/listen/" + encodeURIComponent(view.asset) + "?s=" + start.toFixed(3) + "&e=" + Math.min(end, start + HEAR_MAX).toFixed(3));
    a.onended = () => { if (player === a) { stop(); changed(); } };
    a.play().catch((e) => { if (player === a) { stop(); fail(e); changed(); } });
    player = a; view.playing = what;
  }
  changed();
}

/** a page of passages from number `from`; a transcript other than the one the picks were made from drops them */
function read(from: number, again = false) {
  // picks keep the revision they were read at until the person reads again. Decided now: one made while this read is out is shown what it brings
  const seq = ++view.seq, adopt = again || !view.picks.length;
  view.busy = true; view.error = null; view.from = from; changed();
  api("/api/speech", { asset: view.asset, from, limit: PAGE_SIZE, ...(view.asked && { query: view.asked }) }).then((r) => {
    if (seq !== view.seq) return;
    const d = r as unknown as Read;
    view.lost = view.picks.length > 0 && d.transcript !== view.transcript;
    if (d.transcript !== view.transcript) view.picks = [];
    if (adopt || d.transcript !== view.transcript) view.revision = d.revision;
    view.transcript = d.transcript; view.data = d;
  }, (e: ApiError) => { if (seq === view.seq) { view.data = null; view.error = e; } }).finally(() => { if (seq === view.seq) { view.busy = false; changed(); } });
}
/** read what the project holds now, from the start of the page shown */
function readAgain() { view.added = null; view.suggested = null; read(view.from, true); }
/** show this recording ("" for none) in place of the one shown, whose picks are kept for when it is shown again */
function show(asset: string) {
  stop();
  if (view.asset) view.saved[view.asset] = { picks: view.picks, transcript: view.transcript };
  const kept = view.saved[asset];
  Object.assign(view, { asset, of: fileOf(asset), query: "", asked: "", data: null, back: [], picks: kept?.picks ?? [], transcript: kept?.transcript ?? "", suggested: null, added: null, lost: false, skipped: "", error: null, busy: false });
  view.seq++; // a read still out is of the recording shown before
  if (asset) read(1); else changed();
}
/** the dialog's effect reads a recording it has not shown; one it has is read again on each opening */
export function openPassages() {
  view.open = true;
  if (view.of && view.of === fileOf(chosen())) read(view.from);
  changed();
}
const close = () => { view.open = false; stop(); changed(); };
const search = () => { view.asked = view.query.trim(); view.back = []; read(1); };

function index() {
  view.error = null; view.skipped = "";
  api("/api/moments/index", { words: true, assets: [view.asset] }).then((j) => { view.indexJob = j.id as string; settle(j as Job); changed(); }, (e: ApiError) => { view.error = e; changed(); });
}
onJobOf((j) => {
  if (j.id !== view.indexJob) return false;
  if (j.status !== "running") {
    view.indexJob = null;
    const words = (j.result?.words ?? {}) as { skipped?: string; failed?: { error: string }[] };
    view.skipped = words.skipped || (words.failed ?? []).map((x) => x.error).join("; ");
    if (j.status === "done") read(1); else view.error = j.error!;
  }
  changed();
  return false; // the task center shows it too
});

/** mark the passages inside the stretches suggest_shorts ranks: a mark only, nothing is picked */
function suggest() {
  view.suggesting = true; changed();
  const of = view.of;
  api("/api/shorts/suggest", { asset: view.asset, limit: 50 }).then((r) => {
    if (of !== view.of) return;
    view.suggested = r.candidates as { start: number; end: number }[];
    view.live = view.suggested.length ? t("psgSuggestedN", view.suggested.length) : t("psgSuggestedNone");
  }, (e: ApiError) => { if (of === view.of) view.error = e; }).finally(() => { view.suggesting = false; changed(); });
}

const pickOf = (n: number) => view.picks.findIndex((p) => n >= p.sentences[0].n && n <= p.sentences.at(-1)!.n);
/** the pick passage n would extend: one that ends just before it, else one that starts just after it */
const besides = (n: number) => { const after = view.picks.findIndex((p) => p.sentences.at(-1)!.n === n - 1); return after >= 0 ? after : view.picks.findIndex((p) => p.sentences[0].n === n + 1); };
const changedPicks = (live: string) => { view.added = null; view.lost = false; view.live = live + " " + t("psgSummary", view.picks.length, total().toFixed(1)); changed(); };
function add(x: Passage, join: number) {
  if (join < 0) view.picks = [...view.picks, { key: view.nextKey++, title: "", reason: "", sentences: [x] }];
  else { const p = view.picks[join]; p.sentences = x.n < p.sentences[0].n ? [x, ...p.sentences] : [...p.sentences, x]; }
  changedPicks(t("psgPicked", x.n, (join < 0 ? view.picks.length : join + 1)));
}
const focus = (...ids: string[]) => requestAnimationFrame(() => { for (const id of ids) { const n = document.getElementById(id) as HTMLButtonElement | null; if (n && !n.disabled) { n.focus(); return; } } });
function move(i: number, by: -1 | 1) {
  const p = view.picks[i], to = i + by;
  view.picks = view.picks.filter((x) => x !== p);
  view.picks.splice(to, 0, p);
  changedPicks(t("psgMoved", to + 1));
  focus(`psg-${by < 0 ? "up" : "down"}-${p.key}`, `psg-${by < 0 ? "down" : "up"}-${p.key}`);
}
function remove(i: number) {
  if (view.playing === "pick" + view.picks[i].key) stop();
  view.picks = view.picks.filter((_, k) => k !== i);
  const next = view.picks[Math.min(i, view.picks.length - 1)];
  changedPicks(t("psgRemoved", i + 1));
  focus(next ? `psg-remove-${next.key}` : "psgquery-go");
}

function addAll() {
  const picks = view.picks.map((p) => ({ first: p.sentences[0].n, last: p.sentences.at(-1)!.n, ...(p.title.trim() && { title: p.title.trim() }), ...(p.reason.trim() && { reason: p.reason.trim() }) }));
  view.adding = true; view.error = null; stop(); changed();
  api("/api/ops", { ops: [{ op: "add_passages", asset: view.asset, transcript: view.transcript, picks }], label: "passages " + view.asset, revision: view.revision }).then((r) => {
    const done = (r.results as Dict[])[0];
    view.added = { clips: (done.clips as Dict[]).length, seconds: done.total_seconds as number, warnings: (done.warnings ?? []) as Added["warnings"] };
    view.picks = []; view.revision = r.revision as number;
    view.live = t("psgAdded", view.added.clips, view.added.seconds.toFixed(1));
  }, (e: ApiError) => { view.error = e; }).finally(() => { view.adding = false; changed(); });
}

function Row({ x }: { x: Passage }) {
  const at = pickOf(x.n), join = at < 0 ? besides(x.n) : -1, what = "row" + x.n, label = "psgtext-" + x.n;
  const marked = view.suggested?.some((c) => { const mid = (x.start + x.end) / 2; return mid > c.start && mid < c.end; });
  return (
    <li className={"psgrow" + (at >= 0 ? " on" : "")} data-n={x.n}>
      <Button size="sm" variant="ghost" className="psghear" aria-describedby={label} label={view.playing === what ? t("stop") : t("play")} onClick={() => hear(what, x.start, x.end)} />
      <div className="psgsaid">
        <div className="mut mono">{x.n} · {clock(x.start)} · {x.seconds.toFixed(1)} s{marked && <span className="psgmark"> · {t("psgSuggested")}</span>}</div>
        <div id={label}>{x.text}</div>
        {x.unmeasured && <div className="shwarn">{t("psgMayClip")}</div>}
      </div>
      <Button size="sm" className="psgadd" aria-describedby={label} aria-disabled={at >= 0} variant={at >= 0 ? "ghost" : "secondary"}
        label={at >= 0 ? t("psgIn", at + 1) : join >= 0 ? t("psgJoin", join + 1) : t("psgAdd")} onClick={() => { if (at < 0) add(x, join); }} />
    </li>
  );
}

function Card({ p, i }: { p: Pick; i: number }) {
  const first = p.sentences[0].n, last = p.sentences.at(-1)!.n, what = "pick" + p.key;
  return (
    <li className="psgpick" data-first={first} data-last={last}>
      <fieldset>
        <legend>{t("psgPick", i + 1, seconds(p).toFixed(1))} <span className="mut">{first === last ? t("psgOne", first) : t("psgRun", first, last)}</span></legend>
        <p className="psgwords">{p.sentences.map((s) => s.text).join(" ")}</p>
        <TextInput size="sm" label={t("psgTitle")} value={p.title} onChange={(v) => { p.title = v; changed(); }} width="100%" />
        <TextInput size="sm" label={t("psgReason")} value={p.reason} onChange={(v) => { p.reason = v; changed(); }} width="100%" />
        {seconds(p) > HEAR_MAX && <div className="mut">{t("psgHearsFirst", HEAR_MAX)}</div>}
        <div className="row wrap">
          <Button size="sm" className="psghear" label={view.playing === what ? t("stop") : t("play")} onClick={() => hear(what, startOf(p), endOf(p))} />
          <Button size="sm" variant="ghost" id={"psg-up-" + p.key} className="psgup" label={t("psgUp")} isDisabled={i === 0} onClick={() => move(i, -1)} />
          <Button size="sm" variant="ghost" id={"psg-down-" + p.key} className="psgdown" label={t("psgDown")} isDisabled={i === view.picks.length - 1} onClick={() => move(i, 1)} />
          {last > first && <Button size="sm" variant="ghost" className="psgless" label={t("psgLess", last)} onClick={() => { p.sentences = p.sentences.slice(0, -1); changedPicks(t("psgLessDone", last, i + 1)); }} />}
          <Button size="sm" variant="ghost" id={"psg-remove-" + p.key} className="psgremove" label={t("psgRemove")} onClick={() => remove(i)} />
        </div>
      </fieldset>
    </li>
  );
}

export function PassagesDialog() {
  useChannel("jobs"); // the progress of the index
  const list = media(), d = view.data, code = view.error?.code, rows = d?.passages ?? [];
  const needsIndex = code === "not_indexed" || code === "no_transcript";
  const stale = code === "stale_transcript", moved = !view.adding && !!d && !!st.S && st.S.revision > view.revision; // our own add is heard of before it answers
  const again = stale || code === "conflict" || moved;
  const indexing = view.indexJob === null ? null : task(view.indexJob);
  // What the open dialog shows is of the recording it names, whenever that comes to be: the project's state may arrive after the click, and a recording
  // may be imported, removed or pointed at another file meanwhile. A pending add clears the picks shown when it answers, so it is waited for.
  const named = fileOf(chosen());
  useEffect(() => { if (view.open && !view.adding && named !== view.of) show(chosen()); }, [view.open, view.adding, named]);
  return (
    <Dialog id="passages" isOpen={view.open} onOpenChange={(o) => { if (!o) close(); }} purpose="form" width={960} maxHeight="90vh">
      <DialogHeader title={t("psgDialog")} onOpenChange={(o) => { if (!o) close(); }} />
      <div className="shform">
        <div className="mut">{t("psgNote")}</div>
        <div className="sronly" id="psglive" role="status">{view.live}</div>
        {!list.length ? <div id="psgnomedia">{t("psgNoMedia")}</div> : (
          <form className="shfind psgfind" inert={view.adding} onSubmit={(e) => { e.preventDefault(); search(); }}>
            <Selector id="psgasset" size="sm" label={t("psgSource")} value={chosen()} options={list} onChange={(v) => show(v!)} width="100%" />
            <TextInput id="psgquery" type="search" size="sm" label={t("psgSearch")} value={view.query} onChange={(v) => { view.query = v; changed(); }} width="100%" />
            <Button type="submit" size="sm" id="psgquery-go" label={t("momFind")} isLoading={view.busy} />
          </form>
        )}
        {again && <div id="psgagain" role="alert" className="col"><Banner status="warning" title={stale ? t("psgStale") : t("psgMoved2")} collapsible={false} />
          <div><Button size="sm" id="psgreread" label={t("psgReadAgain")} onClick={readAgain} /></div></div>}
        {view.error && !again && <div id="psgerror" role="alert"><Banner status="error" title={shErr(view.error)} collapsible={false} /></div>}
        {view.lost && <div className="shwarn" id="psglost" role="status">{t("psgLost")}</div>}
        {view.skipped && <div className="shwarn" id="psgskipped">{quoted(view.skipped)}</div>}
        {needsIndex && view.indexJob === null && <div><Button size="sm" id="psgindex" label={t("shIndex")} onClick={index} /></div>}
        {view.indexJob !== null && <ProgressBar label={t("momIndexing")} max={1} value={indexing?.progress ?? 0} hasValueLabel />}
        {view.busy && !d && <div className="mut" role="status">{t("psgReading")}</div>}
        {(d?.warnings ?? []).map((w) => <div key={w.code} className="shwarn">{say(w)}</div>)}
        {view.added && <div id="psgdone" className="col">
          <Banner status="success" title={t("psgAdded", view.added.clips, view.added.seconds.toFixed(1))} collapsible={false} />
          {view.added.warnings.map((w, i) => <div key={i} className="shwarn">{t("psgPickWarn", w.pick, say(w))}</div>)}
        </div>}
        {d && <div className="psgcols" inert={view.adding}>
          <section aria-label={t("psgSpeech")}>
            <div className="row wrap">
              <span className="mut" id="psgcount" role="status">{d.found === undefined ? t("psgTotal", d.passages_total) : t("psgFound", d.found, d.passages_total)}</span>
              <span className="grow" />
              {st.S?.timeline.assets[view.asset]?.kind === "video" && <Button size="sm" variant="ghost" id="psgsuggest" label={t("psgSuggest")} isLoading={view.suggesting} onClick={suggest} />}
            </div>
            {d.found === 0 && <div id="psgnone">{t("psgNone", view.asked)}</div>}
            <ol id="psglist">{rows.map((x) => <Row key={x.n} x={x} />)}</ol>
            {(view.back.length > 0 || d.next !== null) && <div className="row">
              <Button size="sm" id="psgprev" label={t("psgPrev")} isDisabled={!view.back.length} onClick={() => read(view.back.pop()!)} />
              <span className="grow" />
              <Button size="sm" id="psgnext" label={t("psgNext")} isDisabled={d.next === null} onClick={() => { view.back.push(view.from); read(d.next!); }} />
            </div>}
          </section>
          <section id="psgpicks" aria-label={t("psgChosen")}>
            <b>{t("psgChosen")}</b>
            {!view.picks.length && <div className="mut">{t("psgNoPicks")}</div>}
            <ol>{view.picks.map((p, i) => <Card key={p.key} p={p} i={i} />)}</ol>
          </section>
        </div>}
        {d && <div className="psgfoot">
          <span id="psgsum" role="status">{t("psgSummary", view.picks.length, total().toFixed(1))}</span>
          <span className="grow" />
          {view.picks.length > 0 && <Button size="sm" variant="ghost" id="psgreview" label={t("psgReview")} onClick={() => document.getElementById("psgpicks")?.scrollIntoView({ block: "start" })} />}
          <Button size="sm" id="psgaddall" variant="primary" label={t("psgAddAll")} isDisabled={!view.picks.length || again} isLoading={view.adding} onClick={addAll} />
        </div>}
      </div>
    </Dialog>
  );
}
