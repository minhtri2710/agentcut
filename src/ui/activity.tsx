// The History panel as the activity of everyone who edits the project: the page's user ("you") and every agent, by the history's own entries
// (no store of its own). Each entry names its author, revision and time; opened, it lists what the step changed (GET /api/change), draws the
// picture before and after it with the one renderer (/api/frame?revision=), and a change jumps the playhead there and marks the place on the
// timeline (st.flash), a removed clip where it was. The undo and redo buttons say how many edits they move and whose: undo is sequential.
import { useEffect } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Bot, ChevronDown, ChevronRight, History as HistoryIcon, Redo2, Undo2 } from "lucide-react";
import { openExport } from "./export.tsx";
import { hist } from "./history.ts";
import { getLang, t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { changed, findClip, openPath, select, st } from "./state.ts";
import type { ApiError, Dict, HistoryEntry } from "./types.ts";
import { seek } from "./viewer.tsx";

type Side = { revision: number; duration: number };
type Change = { kind: "added" | "removed" | "changed"; what: string; id: string; type?: string; track?: string; inside?: string; t?: number; end?: number; fields?: { key: string; before?: string; after?: string }[] };
type Detail = { before: Side; after: Side; changes: Change[]; more: number };
const details = new Map<string, Detail | { error: ApiError }>(); // by entry key: an entry's change never changes while its neighbour is the same

/** the counts of authors in these entries, as "2 by agent-x, 1 by you" */
const authors = (list: HistoryEntry[]) => {
  const n = new Map<string, number>();
  for (const e of list) n.set(e.author || "unknown", (n.get(e.author || "unknown") ?? 0) + 1);
  return [...n].map(([a, k]) => t("nBy", k, a)).join(", ");
};

/** the playhead goes to a change; its clip is selected when it is still there (a clip inside a compound: the compound), and its place is marked */
function jump(c: Change) {
  if (c.what !== "clip" || c.t === undefined) return;
  if (st.path.length) openPath([]);
  seek(c.t);
  const id = findClip(c.id) ? c.id : c.inside && findClip(c.inside) ? c.inside : null;
  select(id);
  st.flash = { id: c.id, kind: c.kind, track: c.track ?? "", t: c.t, end: c.end ?? c.t };
  st.actT = c.t;
  changed();
}

function Compare({ d, fps }: { d: Detail; fps: number }) {
  const T = st.actT ?? d.changes.find((c) => c.t !== undefined)?.t ?? 0;
  const at = (s: Side) => (s.duration > 0 ? +Math.max(0, Math.min(T, s.duration - 1 / fps)).toFixed(3) : null);
  const pic = (s: Side, which: "actBefore" | "actAfter") => {
    const x = at(s);
    return (
      <figure data-side={which === "actBefore" ? "before" : "after"}>
        {x === null ? <div className="mut acmp-empty">{t("actEmpty")}</div>
          : <img alt={t(which, s.revision, x.toFixed(2))} src={"/api/frame?t=" + x + "&scale=0.25&revision=" + s.revision} />}
        <figcaption className="mut">{t(which, s.revision, x === null ? "-" : x.toFixed(2))}</figcaption>
      </figure>
    );
  };
  return <div className="acmp">{pic(d.before, "actBefore")}{pic(d.after, "actAfter")}</div>;
}

export function Changes({ d }: { d: Pick<Detail, "changes" | "more"> }) {
  if (!d.changes.length) return <div className="mut">{t("actNone")}</div>;
  return (
    <ul className="achanges">
      {d.changes.map((c, i) => (
        <li key={i} data-kind={c.kind} data-id={c.id}>
          <div className="row">
            <Badge variant={c.kind === "removed" ? "error" : c.kind === "added" ? "success" : "info"} label={t(c.kind === "added" ? "kAdded" : c.kind === "removed" ? "kRemoved" : "kChanged")} />
            {c.what === "clip" && c.t !== undefined
              ? <button type="button" className="ajump" onClick={() => jump(c)} aria-label={t("actJump", c.id, c.t.toFixed(2))}>{c.id}<span className="mut">{" " + (c.type ?? "") + " · " + (c.track ?? "") + (c.inside ? " · " + c.inside : "") + " · " + c.t.toFixed(2) + " s"}</span></button>
              : <b>{c.what === "clip" ? c.id : c.what + (c.what === "track" ? " " + c.id + (c.inside ? " · " + c.inside : "") : "")}</b>}
          </div>
          {c.fields && c.fields.length > 0 && (
            <ul className="afields">
              {c.fields.map((f) => <li key={f.key}><span className="mono">{f.key}</span>{": "}<s className="mut">{f.before ?? t("actUnset")}</s>{" → "}<span>{f.after ?? t("actUnset")}</span></li>)}
            </ul>
          )}
        </li>
      ))}
      {d.more > 0 && <li className="mut">{t("actMore", d.more)}</li>}
    </ul>
  );
}

function Entry({ e, i, kind, list, neighbour }: { e: HistoryEntry; i: number; kind: "undo" | "redo"; list: HistoryEntry[]; neighbour: number }) {
  const key = kind + ":" + e.revision + ":" + neighbour, open = st.actOpen === key, d = details.get(key);
  useEffect(() => {
    if (!open || details.has(key)) return;
    fetch("/api/change?stack=" + kind + "&revision=" + e.revision, { cache: "no-store" }).then((r) => r.json()).then((j) => {
      details.set(key, j.ok ? (j as Detail) : { error: j.error }); changed();
    }, (err: Error) => { details.set(key, { error: { code: "offline", message: err.message } }); changed(); });
  }, [open, key]);
  const moved = list.slice(0, i + 1), scope = t(kind === "undo" ? "undoScope" : "redoScope", i + 1, authors(moved));
  const toggle = () => { st.actOpen = open ? null : key; st.actT = null; st.flash = null; changed(); };
  const when = e.time ? new Date(e.time).toLocaleTimeString(getLang(), { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  return (
    <li className={"aentry" + (e.author === "you" ? "" : " other")} data-rev={e.revision}>
      <div className="arow">
        <button type="button" className={kind === "undo" ? "hu" : "hr"} title={scope} aria-label={e.label + ": " + scope} onClick={() => hist(kind, i + 1)}>{e.label || "?"}</button>
        <span className="mut">{t("by", e.author || "unknown")}</span>
        {e.why && <span className="awhy" data-role="why">{t("why", e.why)}</span>}
        <span className="mut mono">{t("actAt", e.revision, when)}</span>
        <button type="button" className="aopen" aria-expanded={open} aria-label={t(open ? "actHide" : "actShow", e.label || "?")} title={t(open ? "actHide" : "actShow", e.label || "?")} onClick={toggle}>{ico(open ? ChevronDown : ChevronRight)}</button>
      </div>
      {open && (
        <div className="adetail" role="region" aria-label={t("actShow", e.label || "?")}>
          <div className="mut ascope">{scope}</div>
          {e.why && <div className="awhydetail">{t("why", e.why)}</div>}
          {!d && <div className="mut">{t("actLoading")}</div>}
          {d && "error" in d && <div className="cerr">{d.error.message}{d.error.hint ? " (" + d.error.hint + ")" : ""}</div>}
          {d && !("error" in d) && [
            <div key="r" className="mut">{t("actRevs", d.before.revision, d.after.revision)}</div>,
            <Compare key="c" d={d} fps={st.S ? st.S.timeline.settings.fps : 30} />,
            <Changes key="l" d={d} />,
          ]}
        </div>
      )}
    </li>
  );
}

/** what the review and the export can say now, each a link to where it is acted on */
function Links() {
  const S = st.S!, r = st.review && st.review.result;
  const errors = S.errors || 0, warnings = S.warnings || 0;
  const review = !r ? t("revNotRun") : t(S.revision !== r.revision ? "revStale" : "revFindings", r.findings.length);
  const ready = errors ? t("readyBlocked", errors) : warnings ? t("readyWarn", warnings) : t("readyOk");
  return (
    <div id="actlinks" className="row wrap">
      <Button id="act-review" size="sm" variant="ghost" label={review} onClick={() => { st.tab = "review"; changed(); }} />
      <Button id="act-export" size="sm" variant="ghost" label={ready} onClick={() => { if (errors) { st.tab = "review"; changed(); } else openExport(); }} />
    </div>
  );
}

/** the undo and redo stacks, newest first: a click undoes (or redoes) every entry down to the one clicked */
export function History() {
  if (!st.S) return <div id="history" className="pbody" />;
  const S = st.S, h = S.history, undo = h.undo.slice().reverse(), redo = h.redo.slice().reverse();
  // an undo entry's change led to the entry above it, or to project.json; a redo entry's came from the one above it, or from project.json
  const next = (l: HistoryEntry[], i: number) => (i > 0 ? l[i - 1].revision : S.revision);
  return (
    <div id="history" className="pbody">
      {st.chat.busy && <div id="agentbusy" role="status">{ico(Bot)} {t("agentRunning")}</div>}
      <Links />
      {!undo.length && !redo.length && <EmptyState isCompact icon={ico(HistoryIcon)} title={t("history")} />}
      {undo.length ? <div className="ihead">{ico(Undo2)} {t("undoStack")}</div> : null}
      <ul id="hundo">{undo.map((e, i) => <Entry key={"u" + e.revision} e={e} i={i} kind="undo" list={undo} neighbour={next(undo, i)} />)}</ul>
      {(h.total.undo > h.undo.length || h.total.undo >= h.cap) && <div id="hlimit" className="mut">{t("histShown", h.undo.length, h.total.undo, h.cap)}</div>}
      {redo.length ? [<div key="rh" className="ihead">{ico(Redo2)} {t("redoStack")}</div>, <ul key="rl" id="hredo">{redo.map((e, i) => <Entry key={"r" + e.revision} e={e} i={i} kind="redo" list={redo} neighbour={next(redo, i)} />)}</ul>] : null}
    </div>
  );
}
