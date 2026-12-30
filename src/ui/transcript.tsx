import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { AudioLines, Eraser, Scissors } from "lucide-react";
import { api, ops } from "./api.ts";
import { clipWords, cutOut, cutWords, fillerMarks } from "./edits.ts";
import { t } from "./i18n.ts";
import { browserKey } from "./keyboard.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, findClip, S, select, st, trackOf, useChannel, V } from "./state.ts";
import type { ApiError, Clip } from "./types.ts";
import { playsForward } from "../playback.ts";
import { seek } from "./viewer.tsx";

/** the clip the transcript is of: the selected video/audio clip whose source plays forward at one speed (what remove_range cuts) */
function txClip(): Clip | null {
  const c = st.S && st.sel && !V().nested ? findClip(st.sel) : null;
  return c && (c.type === "video" || c.type === "audio") && c.asset && playsForward(c) ? c : null;
}
const keyOf = (c: Clip) => c.asset + "|" + (S().timeline.assets[c.asset] || {}).path;
const timing = (x: Clip | null) => x && JSON.stringify([x.asset, x.in, x.start, x.duration, x.speed]);

/** the pauses the filler marks need: read after the words, so the transcript works while they are read and when they cannot be */
function loadRuns(c: Clip, k = keyOf(c)) {
  const tx = st.tx[k]!; // k: the key the words are kept under; a relinked asset has another one
  tx.speech = undefined; changed();
  api("/api/speech-runs", { asset: c.asset }).then((r) => { tx.speech = r.speech; changed(); }, (e: ApiError) => { tx.speech = null; changed(); fail(e); });
}

function load(c: Clip) {
  const k = keyOf(c);
  st.tx[k] = { busy: true }; changed();
  api("/api/transcript", { asset: c.asset }).then((r) => { st.tx[k] = { words: r.words }; loadRuns(c, k); }, (e: ApiError) => { delete st.tx[k]; changed(); fail(e); });
}

/** The cut is made only with words that still match the file: the server's copy follows the file's version, so a source replaced since the panel loaded refreshes the words instead. */
function cut(c: Clip) {
  const k = keyOf(c), had = st.tx[k]!.words!, { a, b } = st.txSel!;
  api("/api/transcript", { asset: c.asset }).then((r) => {
    const now = findClip(c.id); // the project may have changed while the words were checked: cut only the clip the words were picked on
    if (JSON.stringify(r.words) !== JSON.stringify(had) || timing(now) !== timing(c)) { st.tx[k] = { words: r.words }; st.txSel = null; loadRuns(c, k); fail({ code: "stale", message: t("txStale") }); return; }
    ops([cutWords(now!, clipWords(now!, had), a, b)], "cut words from " + c.id).then((x) => { if (x) { st.txSel = null; changed(); } });
  }, (e: ApiError) => fail(e));
}

/** Puts back the stretch after `left` with one restore_range, under the same rule as a cut: only while the words and the clips are the ones it was chosen from. */
function restore(left: Clip, c: Clip) {
  const k = keyOf(c), had = st.tx[k]!.words!, pieces = () => JSON.stringify([left, c].map((x) => timing(findClip(x.id)))), was = pieces();
  api("/api/transcript", { asset: c.asset }).then((r) => {
    if (JSON.stringify(r.words) !== JSON.stringify(had) || pieces() !== was) { st.tx[k] = { words: r.words }; st.txSel = null; loadRuns(c, k); fail({ code: "stale", message: t("txStale") }); return; }
    // the two pieces may become one, under the id of the first
    ops([{ op: "restore_range", id: left.id }], "restore words after " + left.id).then((x) => { if (x) { st.txSel = null; select(left.id); } });
  }, (e: ApiError) => fail(e));
}

/** Removes what is marked, with one remove_fillers: only while the words, the pauses and the clip are still the ones the marks were made from, else they are refreshed. */
function removeFillers(c: Clip) {
  const k = keyOf(c), tx = st.tx[k]!;
  tx.removing = true; changed();
  const done = () => { tx.removing = false; changed(); };
  Promise.all([api("/api/transcript", { asset: c.asset }), api("/api/speech-runs", { asset: c.asset })]).then(([r, p]) => {
    if (JSON.stringify([r.words, p.speech]) !== JSON.stringify([tx.words, tx.speech]) || timing(findClip(c.id)) !== timing(c)) {
      st.tx[k] = { words: r.words, speech: p.speech }; st.txSel = null; changed(); fail({ code: "stale", message: t("txStaleFill") }); return;
    }
    return ops([{ op: "remove_fillers", id: c.id }], "remove fillers from " + c.id).then((x) => { if (x) st.txSel = null; done(); });
  }).catch((e: ApiError) => { done(); fail(e); });
}

export function Transcript() {
  useChannel("t"); // the word under the playhead is marked
  const c = txClip(), tx = c ? st.tx[keyOf(c)] : undefined;
  if (!c) return <div id="transcript" className="pbody"><EmptyState isCompact icon={ico(AudioLines)} title={t("transcript")} description={t("txPick")} /></div>;
  if (!tx || !tx.words) return (
    <div id="transcript" className="pbody">
      <EmptyState isCompact icon={ico(AudioLines)} title={c.id} description={t("txHint")}
        actions={<Button id="txgo" size="sm" variant="primary" label={tx ? t("txBusy") : t("txGo")} isLoading={!!tx} onClick={() => load(c)} />} />
    </div>
  );
  const ws = clipWords(c, tx.words), x = st.txSel && st.txSel.id === c.id && ws[st.txSel.a] && ws[st.txSel.b] ? st.txSel : null, sel = x && [Math.min(x.a, x.b), Math.max(x.a, x.b)];
  const marks = tx.speech ? fillerMarks(c, tx.words, tx.speech) : null;
  const back = cutOut(trackOf(c.id)!.clips, c, tx.words), cutCount = back.filter((x, i) => x && !ws[i]!.on).length;
  const mark = (i: number) => (marks?.cut.includes(i) ? "fill" : marks?.left.includes(i) ? "kept" : "");
  return (
    <div id="transcript" className="pbody" onKeyDown={(e) => { if ((e.key === "Delete" || e.key === "Backspace") && sel && !browserKey(e)) { e.preventDefault(); e.stopPropagation(); cut(c); } }}>
      <div className="mut">{t("txHint")}</div>
      <div className="row wrap">
        <Button id="txcut" size="sm" variant="destructive" icon={ico(Scissors)} label={t("txCut")} isDisabled={!sel} onClick={() => cut(c)} />
        {tx.speech === null
          ? <Button id="txruns" size="sm" variant="secondary" label={t("txRunsRetry")} onClick={() => loadRuns(c)} />
          : <Button id="txfill" size="sm" variant="secondary" icon={ico(Eraser)} label={marks ? t("txFillers", marks.cut.length) : t("txRuns")} isDisabled={!marks?.cut.length} isLoading={!marks || !!tx.removing} onClick={() => removeFillers(c)} />}
      </div>
      {!!marks?.left.length && <div className="mut">{t("txLeftIn", marks.left.length)}</div>}
      {!!cutCount && <div className="mut" id="txcutout">{t("txCutOut", cutCount)}</div>}
      <p id="words">
        {!ws.length && <span className="mut">{t("txNone")}</span>}
        {ws.map((w, i) => { const m = mark(i), said = m ? t(m === "fill" ? "txFill" : "txKept") : "", left = w.on ? null : back[i]; return left ? (
          <button key={i} type="button" className="word cut" data-i={i} title={t("txRestore")} aria-label={w.text + ", " + t("txRestore")} onClick={() => restore(left, c)}>{w.text}</button>
        ) : (
          <button key={i} type="button" title={said || undefined} aria-label={said ? w.text + ", " + said : undefined} className={"word" + (m && " " + m) + (w.on ? "" : " off") + (sel && i >= sel[0] && i <= sel[1] ? " pick" : "") + (w.on && st.t >= w.t0 && st.t < w.t1 ? " now" : "")} disabled={!w.on} data-i={i}
            onClick={(e) => { st.txSel = { id: c.id, a: e.shiftKey && x ? x.a : i, b: i }; seek(Math.max(w.t0, 0)); }}>{w.text}</button>
        ); })}
      </p>
    </div>
  );
}
