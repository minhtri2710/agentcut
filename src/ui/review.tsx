import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { CircleCheck, ListChecks, RefreshCw, Repeat } from "lucide-react";
import { api, ops } from "./api.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, findClip, openPath, select, st } from "./state.ts";
import { start } from "./time.ts";
import type { ApiError, Dict, Issue } from "./types.ts";
import { seek } from "./viewer.tsx";
import { cleanWhy } from "../why.ts";

function runReview(loop: boolean) {
  st.review = { busy: true, loop }; changed();
  api("/api/review", { loop }).then((r) => { st.review = { busy: false, loop, result: r }; changed(); }, (e: ApiError) => { st.review = null; changed(); fail(e); });
}

/** one join: its two frames, what was measured, and whether a finding below is about it */
function LoopPoint({ p, findings }: { p: Dict; findings: Dict[] }) {
  const mine = findings.filter((f) => String(f.type).startsWith("loop_") && f.id === p.id).length, g = p.picture, s = p.sound;
  const title = p.id ? t("loopClip", p.id, p.t.toFixed(2)) : t("loopVideo");
  return (
    <section className="looppoint" data-id={p.id ?? ""}>
      <div className="row"><Badge variant={mine || p.unchecked ? "warning" : "success"} label={mine ? t("loopBad", mine) : p.unchecked ? t("loopUnchecked", p.unchecked) : t("loopOk")} /></div>
      <button type="button" className="loopgo" onClick={() => goTo({ t: p.t, id: p.id })}>{title}</button>
      {p.url && <img src={p.url} alt={title + ". " + t("loopFrames")} />}
      {p.url && <div className="mut">{t("loopFrames")}</div>}
      {g && <div className="mut" data-role="picture">{t("loopPicture", g.difference, g.ordinary)}</div>}
      {!p.unchecked && <div className="mut" data-role="sound">{s ? t("loopSound", s.step, s.beside, s.level_before_db, s.level_after_db) : t("loopNoSound")}</div>}
    </section>
  );
}

/** a finding: the playhead goes to its time, and its clip (on the timeline, not inside a compound) is selected */
export function goTo(f: Dict) {
  if (st.path.length) openPath([]);
  if (f.t !== undefined) seek(f.t);
  if (f.id && findClip(f.id)) select(f.id);
}

/** a validation issue's clip: its path names it as <id> */
const issueClip = (i: Issue) => /<([^>]+)>/.exec(i.path)?.[1];
function issueAt(i: Issue): Dict { const id = issueClip(i), c = id ? findClip(id) : null; return { id, t: c ? start(c) : undefined }; }

export function Review() {
  const rv = st.review, r = rv && rv.result, stale = !!(r && st.S && st.S.revision !== r.revision);
  const issues = st.S ? st.S.issues ?? [] : [];
  return (
    <div id="review" className="pbody">
      <div className="row">
        <Button id="runreview" size="sm" variant="primary" icon={ico(ListChecks)} label={rv && rv.busy ? t("reviewing") : t("runReview")} isLoading={!!(rv && rv.busy)} isDisabled={!st.S} onClick={() => runReview(false)} />
        <Button id="runloop" size="sm" icon={ico(Repeat)} label={t("loopCheck")} tooltip={t("loopCheckTip")} isDisabled={!st.S || !!(rv && rv.busy)} onClick={() => runReview(true)} />
      </div>
      {issues.length > 0 && (
        <ul id="issuelist" aria-label={t("issues", st.S!.errors || 0, st.S!.warnings || 0)}>
          {issues.map((i, n) => (
            <li key={n} data-level={i.level} role="button" tabIndex={0} onClick={() => goTo(issueAt(i))} onKeyDown={(e) => { if (e.key === "Enter") goTo(issueAt(i)); }}>
              <div className="row"><Badge variant={i.level === "error" ? "error" : "warning"} label={t(i.level === "error" ? "lvlError" : "lvlWarning")} /><span className="mut mono">{issueClip(i) ?? ""}</span></div>
              <div>{i.message}</div>
              {i.hint && <div className="mut">{t("fixHint", i.hint)}</div>}
            </li>
          ))}
        </ul>
      )}
      {r && <div className="mut" id="reviewfor">{(r.clean ? t("clean") : t("findingsN", r.findings.length)) + " · " + t("forRevision", r.revision)}{stale ? " · " + t("staleReview") : ""}</div>}
      {stale && <Button id="rerunreview" size="sm" icon={ico(RefreshCw)} label={t("rerunReview", st.S!.revision)} isDisabled={!!(rv && rv.busy)} onClick={() => runReview(!!rv!.loop)} />}
      {r && r.loop_points && (
        <div id="looppoints" className={stale ? "stale" : ""}>
          {r.loop_points.map((p: Dict) => <LoopPoint key={p.id ?? ""} p={p} findings={r.findings} />)}
          <div className="mut">{t("loopPlayer")}</div>
        </div>
      )}
      {r && r.clean && <EmptyState isCompact icon={ico(CircleCheck)} title={t("clean")} />}
      {r && (
        <ul id="findings" className={stale ? "stale" : ""}>
          {r.findings.map((f: Dict, i: number) => (
            <li key={i} data-type={f.type} role="button" tabIndex={0} onClick={() => goTo(f)} onKeyDown={(e) => { if (e.key === "Enter") goTo(f); }}>
              <div className="row"><Badge variant="warning" label={f.type} /><span className="mut mono">{(f.t !== undefined ? f.t.toFixed(2) + " s" : "") + (f.id ? " · " + f.id : "")}</span></div>
              <div>{f.message}</div>
              {f.hint && <div className="mut">{t("fixHint", f.hint)}</div>}
              {f.confidence !== undefined && <div className="mut" data-role="basis">{t("confidenceOf", Math.round(f.confidence * 100)) + " · " + Object.entries(f.basis ?? {}).map(([k, v]) => k + " " + v).join(", ")}</div>}
              {f.limits && <div className="mut" data-role="limits">{t("limitsOf", f.limits)}</div>}
              {f.fix && <Button size="sm" className="findfix" label={stale ? t("findingStale") : t("findingFix", f.fix.label)} isDisabled={stale || !st.S}
                onClick={(e: { stopPropagation(): void }) => { e.stopPropagation(); ops(f.fix.ops, "review " + f.type, r.revision, cleanWhy(String(f.message ?? ""))).then((x) => { if (x) { st.review = null; changed(); } }); }} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
