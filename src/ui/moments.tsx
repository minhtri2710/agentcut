// The Media tab's Moments view: search the moment catalog of the project's media (moments.ts) by words or measured tags, in English or Vietnamese.
// Index builds the catalog as a task of the task center (one decode per file version, at a low priority: playback and editing go first; a second
// Index measures only what changed). A result shows its frame, range, quality and why it matched; clicking it shows that frame of the source on the
// timeline if a clip there plays it (the playhead jumps), and Insert adds the range to the main track (or music, for sound) as one undoable edit.
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ScanSearch } from "lucide-react";
import { api, ops } from "./api.ts";
import { t } from "./i18n.ts";
import { onJobOf, settle } from "./jobs.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { openPassages } from "./passages.tsx";
import { openShorts } from "./shorts.tsx";
import { changed, select, st } from "./state.ts";
import type { Dict, Job } from "./types.ts";
import { seek } from "./viewer.tsx";

export const moments = { query: "", bad: false, busy: false, result: null as Dict | null, job: null as string | null };
const fmt = (s: number) => Math.floor(s / 60) + ":" + (s % 60).toFixed(1).padStart(4, "0");

export function findMoments() {
  moments.busy = true; changed();
  api("/api/moments/find", { query: moments.query, include_excluded: moments.bad }).then((r) => { moments.result = r; }, fail).finally(() => { moments.busy = false; changed(); });
}
function indexMedia() {
  api("/api/moments/index", {}).then((j) => { moments.job = j.id as string; settle(j as Job); changed(); }, fail);
}
onJobOf((j) => {
  if (j.id !== moments.job) return false;
  if (j.status !== "running") { moments.job = null; findMoments(); }
  return false; // the task center shows it too
});

let player: HTMLAudioElement | null = null;
function listen(m: Dict) {
  player?.pause();
  player = new Audio("/api/listen/" + encodeURIComponent(m.asset as string) + "?s=" + Number(m.start).toFixed(3) + "&e=" + Math.min(Number(m.end), Number(m.start) + 30).toFixed(3));
  player.play().catch(fail);
}
/** what the sound measures say of a moment, in words: its kinds, the onset, clipping, and whether speech was checked */
function soundLine(s: Dict) {
  const parts = (s.kinds as string[]).map((k) => t(("snd_" + k) as "snd_quiet"));
  if (s.event) parts.unshift(t("sndEvent", Math.round((s.event as Dict).rise_db as number)));
  if (s.clipped) parts.push(t("sndClipped"));
  if (s.rhythm) parts.push(t("sndRhythm"));
  parts.push(t(s.speech === "heard" ? "sndSpeech" : s.speech === "none heard" ? "sndNoSpeech" : "sndUnchecked"));
  return parts.join(" · ");
}

function goTo(m: Dict) {
  const on = (m.on_timeline as { id: string; t: number }[])[0];
  if (on) { seek(on.t); select(on.id); }
}

export function Moments() {
  const r = moments.result, list = (r?.results ?? []) as Dict[];
  return (
    <div id="moments" className="col">
      <form className="row" onSubmit={(e) => { e.preventDefault(); findMoments(); }}>
        <TextInput id="mquery" type="search" size="sm" label={t("momFind")} isLabelHidden placeholder={t("momHint")} value={moments.query} onChange={(v) => { moments.query = v; changed(); }} width="100%" />
        <Button type="submit" size="sm" id="mfind" label={t("momFind")} isLoading={moments.busy} />
      </form>
      <div className="row wrap">
        <Button size="sm" id="mpassages" label={t("psgOpen")} tooltip={t("psgOpenTitle")} onClick={openPassages} />
        <Button size="sm" id="mshorts" label={t("shOpenDialog")} tooltip={t("shOpenTitle")} onClick={openShorts} />
      </div>
      <div className="row">
        <CheckboxInput id="mbad" label={t("momExcluded")} value={moments.bad} onChange={(v: boolean) => { moments.bad = v; findMoments(); }} />
        <span className="grow" />
        <Button size="sm" variant="ghost" id="mindex" label={moments.job ? t("momIndexing") : t("momIndex")} tooltip={t("momIndexTitle")} isDisabled={!!moments.job} onClick={indexMedia} />
      </div>
      {r && <div className="mut" id="mcount">{t("momCount", r.total as number, r.excluded as number, (r.unindexed as string[]).length)}</div>}
      {r && !list.length && <EmptyState isCompact icon={ico(ScanSearch)} title={t("momNone")} description={t("momNoneHint")} />}
      <ul id="mresults">
        {list.map((m) => {
          const a = st.S?.timeline.assets[m.asset as string], pic = a && (a.kind === "video" || a.kind === "image"), here = (m.on_timeline as Dict[]).length > 0;
          return (
            <li key={m.asset + "@" + m.start + m.kind} className={"moment" + ((m.exclusions as Dict[]).length ? " excluded" : "")} data-asset={m.asset} data-start={m.start as number}>
              <button type="button" className="mthumb" title={here ? t("momJump") : t("momNotOn")} disabled={!here} onClick={() => goTo(m)}>
                {pic ? <img src={"/api/thumb/" + encodeURIComponent(m.asset as string) + "?t=" + Number(m.thumb_t).toFixed(2) + "&placeholder"} alt="" loading="lazy" /> : <span className="aicon">♪</span>}
              </button>
              <div className="mbody">
                <div className="row"><b>{m.file as string}</b><span className="grow" /><span className="mono mut">{fmt(m.start as number)}–{fmt(m.end as number)}</span></div>
                <div className="mut mtags">{[...(m.labels as string[]).map((x) => "“" + x + "”"), ...(m.tags as string[])].join(" · ")}</div>
                {m.words ? <div className="mut mwords">{m.words as string}</div> : null}
                {m.sound ? <div className="mut msound" title={t("sndTitle")}>{soundLine(m.sound as Dict)}</div> : null}
                <div className="row mut"><span title={t("momQualityTitle")}>{t("momQuality", Math.round((m.quality as number) * 100))}</span>
                  {(m.exclusions as Dict[]).length > 0 && <span className="mex">{(m.exclusions as Dict[]).map((e) => e.reason).join(", ")}</span>}
                  <span className="grow" />
                  {m.sound ? <Button size="sm" variant="ghost" className="mlisten" label={t("momListen")} onClick={() => listen(m)} /> : null}
                  {m.keep ? <Button size="sm" variant="ghost" className="mkeep" label={t("momKeep")} tooltip={t("momKeepTitle")} onClick={() => ops([m.keep as Dict], "keep sound " + m.asset + " " + m.start)} /> : null}
                  <Button size="sm" className="minsert" label={t("momInsert")} onClick={() => ops([m.insert as Dict], "insert " + m.asset + " " + m.start)} /></div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
