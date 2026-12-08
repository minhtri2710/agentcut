import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { CircleCheck, History as HistoryIcon, ListChecks, Redo2, Undo2 } from "lucide-react";
import { api } from "./api.ts";
import { hist } from "./history.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail, show } from "./messages.ts";
import { $, changed, findClip, openPath, select, st } from "./state.ts";
import type { ApiError, Dict, HistoryEntry } from "./types.ts";
import { seek } from "./viewer.tsx";

function runReview() {
  const previous = st.review?.result;
  st.review = { busy: true, result: previous }; changed();
  api("/api/review").then((r) => { st.review = { busy: false, result: r }; changed(); }, (e: ApiError) => {
    st.review = { busy: false, result: previous }; changed(); fail(e);
  });
}

/** a finding: the playhead goes to its time, and its clip (on the timeline, not inside a compound) is selected */
function goTo(f: Dict) {
  const time = f.evidence?.t ?? f.t, clip = f.evidence?.clip_id ?? f.id;
  if (time !== undefined) seek(time);
  if (!clip || (!st.path.length && clip === st.sel)) return;
  if ($<HTMLTextAreaElement>("insp").value !== st.inspBase) {
    show("err", t("reviewDraft"));
    return;
  }
  if (st.path.length) openPath([]);
  if (findClip(clip)) select(clip);
}

export function Review() {
  const rv = st.review, r = rv && rv.result;
  return (
    <div id="review" className="pbody">
      <div className="row">
        <Button id="runreview" size="sm" variant="primary" icon={ico(ListChecks)} label={rv && rv.busy ? t("reviewing") : t("runReview")} isLoading={!!(rv && rv.busy)} isDisabled={!st.S} onClick={runReview} />
      </div>
      {r && <div className="mut" role="status">{(r.clean ? t("clean") : t("findingsN", r.findings.length)) + " · " + t("forRevision", r.revision)}{st.S && st.S.revision !== r.revision ? " · " + t("staleReview") : ""}</div>}
      {r && r.clean && <EmptyState isCompact icon={ico(CircleCheck)} title={t("clean")} />}
      {r && (
        <ul id="findings">
          {(["new", "unchanged", "resolved", "not_compared"] as const).flatMap((status) => r.diff[status].map((f: Dict, i: number) => (
            <li key={status + i} data-type={f.type} data-status={status} onClick={() => goTo(f)}>
              <button type="button" className="review-finding" title={f.hint || ""}>
                {f.evidence?.url && <img src={f.evidence.url} alt="" loading="lazy" />}
                <span className="review-detail">
                  <span className="row"><Badge variant={status === "resolved" ? "success" : "warning"} label={f.type} />
                    <span className="mut">{t(status === "new" ? "reviewNew" : status === "resolved" ? "reviewResolved" : status === "unchanged" ? "reviewUnchanged" : "reviewNotCompared")}</span></span>
                  <span className="mut mono">{(f.t !== undefined ? f.t.toFixed(2) + " s" : "") + (f.evidence?.clip_id ? " · " + f.evidence.clip_id : "")}</span>
                  <span>{f.message}</span>
                </span>
              </button>
            </li>
          )))}
        </ul>
      )}
    </div>
  );
}

/** the undo and redo stacks, newest first: a click undoes (or redoes) every entry down to the one clicked */
export function History() {
  const h = st.S ? st.S.history : { undo: [], redo: [] };
  const row = (e: HistoryEntry, i: number, kind: "undo" | "redo") => (
    <li key={kind + i}>
      <button type="button" title={t(kind === "undo" ? "undoTo" : "redoTo")} onClick={() => hist(kind, i + 1)}>{e.label || "?"}</button>
      <span className="mut">{t("by", e.author || "unknown")}</span>
    </li>
  );
  return (
    <div id="history" className="pbody">
      {!h.undo.length && !h.redo.length && <EmptyState isCompact icon={ico(HistoryIcon)} title={t("history")} />}
      {h.undo.length ? <div className="ihead">{ico(Undo2)} {t("undoStack")}</div> : null}
      <ul id="hundo">{h.undo.slice().reverse().map((e, i) => row(e, i, "undo"))}</ul>
      {h.redo.length ? [<div key="rh" className="ihead">{ico(Redo2)} {t("redoStack")}</div>, <ul key="rl" id="hredo">{h.redo.slice().reverse().map((e, i) => row(e, i, "redo"))}</ul>] : null}
    </div>
  );
}
