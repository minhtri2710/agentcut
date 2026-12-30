import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { AudioLines, Eraser, Scissors } from "lucide-react";
import { api, ops } from "./api.ts";
import { cutOut, fillerMarks } from "./edits.ts";
import { t } from "./i18n.ts";
import { browserKey } from "./keyboard.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, findClip, S, select, st, trackOf, useChannel, V } from "./state.ts";
import type { ApiError, Clip, Op } from "./types.ts";
import { playsForward } from "../playback.ts";
import { clipWords, type Reason, readClip } from "../takes.ts";
import { sourceLen } from "../schema.ts";
import { seek } from "./viewer.tsx";

/** the clip the transcript is of: the selected video/audio clip whose source plays forward at one speed (what remove_range cuts) */
function txClip(): Clip | null {
  const c = st.S && st.sel && !V().nested ? findClip(st.sel) : null;
  return c && (c.type === "video" || c.type === "audio") && c.asset && playsForward(c) ? c : null;
}
const keyOf = (c: Clip) => c.asset + "|" + (S().timeline.assets[c.asset] || {}).path;
/** what the server's words are kept as */
const kept = (r: any) => ({ words: r.words, transcript: r.transcript, language: r.language });
/** no pauses (yet): one value, so what is read from the words is kept between draws */
const NO_RUNS: number[][] = [];
const REASONS: Record<Reason, "txRestart" | "txRepeat" | "txCorrection" | "txStutter"> = { restart: "txRestart", repeat: "txRepeat", correction: "txCorrection", stutter: "txStutter" };
const clock = (s: number) => Math.floor(s / 60) + ":" + (s % 60).toFixed(1).padStart(4, "0");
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
  api("/api/transcript", { asset: c.asset }).then((r) => { st.tx[k] = kept(r); loadRuns(c, k); }, (e: ApiError) => { delete st.tx[k]; changed(); fail(e); });
}

/** The words the panel holds no longer match the file or the clip: say so and show the new ones. */
function stale(c: Clip, k: string, r: any) {
  st.tx[k] = kept(r); st.txSel = null; loadRuns(c, k); fail({ code: "stale", message: t("txStale") });
}

/** One cut_words over these ranges of the transcript (one undo step). The cut is made only with words that still match the file: the server's copy follows
 *  the file's version, so a source replaced since the panel loaded refreshes the words instead. */
function cut(c: Clip, ranges: number[][]) {
  const k = keyOf(c), had = st.tx[k]!.transcript;
  api("/api/transcript", { asset: c.asset }).then((r) => {
    if (r.transcript !== had || timing(findClip(c.id)) !== timing(c)) return stale(c, k, r); // the project may have changed while the words were checked: cut only the clip they were picked on
    ops([{ op: "cut_words", id: c.id, transcript: had, ranges }], "cut words from " + c.id).then((x) => { if (x) { st.txSel = null; changed(); } });
  }, (e: ApiError) => fail(e));
}

/** Puts back a stretch with the restore_range a word offers, under the same rule as a cut: only while the words and the clips are the ones it was chosen from. */
function restore(op: Op, c: Clip) {
  const k = keyOf(c), had = st.tx[k]!.transcript, ids = [op.id as string, c.id];
  const pieces = () => JSON.stringify(ids.map((id) => timing(findClip(id)))), was = pieces();
  api("/api/transcript", { asset: c.asset }).then((r) => {
    if (r.transcript !== had || pieces() !== was) return stale(c, k, r);
    // two pieces may become one, under the id of the first
    ops([op], "restore words of " + op.id).then((x) => { if (x) { st.txSel = null; select(op.id as string); } });
  }, (e: ApiError) => fail(e));
}

/** Removes what is marked, with one remove_fillers: only while the words, the pauses and the clip are still the ones the marks were made from, else they are refreshed. */
function removeFillers(c: Clip) {
  const k = keyOf(c), tx = st.tx[k]!;
  tx.removing = true; changed();
  const done = () => { tx.removing = false; changed(); };
  Promise.all([api("/api/transcript", { asset: c.asset }), api("/api/speech-runs", { asset: c.asset })]).then(([r, p]) => {
    if (JSON.stringify([r.transcript, p.speech]) !== JSON.stringify([tx.transcript, tx.speech]) || timing(findClip(c.id)) !== timing(c)) {
      st.tx[k] = { ...kept(r), speech: p.speech }; st.txSel = null; changed(); fail({ code: "stale", message: t("txStaleFill") }); return;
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
  // takes are told apart by the pauses, so they are marked once those are read (or cannot be)
  const read = readClip(trackOf(c.id)!.clips, c, tx.words, tx.speech ?? NO_RUNS, tx.language ?? null), ws = clipWords(c, read.said);
  const groups = tx.speech === undefined ? [] : read.groups;
  const x = st.txSel && st.txSel.id === c.id && ws[st.txSel.a] && ws[st.txSel.b] ? st.txSel : null, sel = x && [Math.min(x.a, x.b), Math.max(x.a, x.b)];
  const marks = tx.speech ? fillerMarks(c, tx.words, tx.speech) : null;
  const asset = S().timeline.assets[c.asset], back = cutOut(trackOf(c.id)!.clips, c, read, sourceLen(asset, c.type)), cutCount = back.filter((b, i) => b && !ws[i]!.on).length;
  const mark = (i: number) => (marks?.cut.includes(i) ? "fill" : marks?.left.includes(i) ? "kept" : "");
  // the words of every attempt but the last of its sentence: "sentence.attempt", which the word carries as a number and a name
  const spoiled = new Map<number, { g: number; n: number; first: boolean }>();
  groups.forEach((g, k) => g.slice(0, -1).forEach((a, n) => { for (let i = a.first; i <= a.last; i++) spoiled.set(i, { g: k + 1, n: n + 1, first: i === a.first }); }));
  return (
    <div id="transcript" className="pbody" onKeyDown={(e) => { if ((e.key === "Delete" || e.key === "Backspace") && sel && !browserKey(e)) { e.preventDefault(); e.stopPropagation(); cut(c, [sel]); } }}>
      <div className="mut">{t("txHint")}</div>
      <div className="row wrap">
        <Button id="txcut" size="sm" variant="destructive" icon={ico(Scissors)} label={t("txCut")} isDisabled={!sel} onClick={() => cut(c, [sel!])} />
        {tx.speech === null
          ? <Button id="txruns" size="sm" variant="secondary" label={t("txRunsRetry")} onClick={() => loadRuns(c)} />
          : <Button id="txfill" size="sm" variant="secondary" icon={ico(Eraser)} label={marks ? t("txFillers", marks.cut.length) : t("txRuns")} isDisabled={!marks?.cut.length} isLoading={!marks || !!tx.removing} onClick={() => removeFillers(c)} />}
      </div>
      {!!marks?.left.length && <div className="mut">{t("txLeftIn", marks.left.length)}</div>}
      {!!cutCount && <div className="mut" id="txcutout">{t("txCutOut", cutCount)}</div>}
      {!!groups.length && (
        <section id="takes" aria-label={t("txTakes", groups.length)}>
          <div className="mut">{t("txTakes", groups.length)}</div>
          <div className="mut">{t("txTakesHint")}</div>
          <ol>
            {groups.map((g, k) => (
              <li key={g[0]!.first} className="takegroup">
                {g.map((a, n) => (
                  <div key={a.first} className="take">
                    <button type="button" className="takesay" onClick={() => seek(Math.max(read.at[a.first]!.t0, 0))}>
                      <b>{k + 1}.{n + 1}</b> <span className="mut">{clock(Math.max(read.at[a.first]!.t0, 0))}</span> <span>{tx.words!.slice(a.first, a.last + 1).map((w) => w.text).join(" ")}</span>
                    </button>
                    <div className="row wrap">
                      <Button size="sm" variant="secondary" className="takekeep" label={t("txTakeKeep", k + 1 + "." + (n + 1))} onClick={() => cut(c, g.filter((o) => o !== a).map((o) => [o.first, o.last]))} />
                      <span className="mut">
                        {[n === g.length - 1 ? t("txStays") : a.take && t(REASONS[a.take.reason]), !read.cutOf(a.first, a.last).clean && t("txApprox")].filter(Boolean).join(" · ")}
                      </span>
                    </div>
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </section>
      )}
      <p id="words">
        {!ws.length && <span className="mut">{t("txNone")}</span>}
        {ws.map((w, i) => {
          const m = mark(i), take = spoiled.get(i), left = w.on ? null : back[i];
          const said = [m && t(m === "fill" ? "txFill" : "txKept"), take && t("txTakeWord", take.g + "." + take.n)].filter(Boolean).join(", ");
          return left ? (
            <button key={i} type="button" className="word cut" data-i={i} title={t("txRestore")} aria-label={w.text + ", " + t("txRestore")} onClick={() => restore(left, c)}>{w.text}</button>
          ) : (
            <button key={i} type="button" title={said || undefined} aria-label={said ? w.text + ", " + said : undefined} data-take={take?.first && w.on ? take.g + "." + take.n : undefined}
              className={"word" + (m && " " + m) + (take ? " again" : "") + (w.on ? "" : " off") + (sel && i >= sel[0]! && i <= sel[1]! ? " pick" : "") + (w.on && st.t >= w.t0 && st.t < w.t1 ? " now" : "")} disabled={!w.on} data-i={i}
              onClick={(e) => { st.txSel = { id: c.id, a: e.shiftKey && x ? x.a : i, b: i }; seek(Math.max(w.t0, 0)); }}>{w.text}</button>
          );
        })}
      </p>
    </div>
  );
}
