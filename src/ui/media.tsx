import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { TextInput } from "@astryxdesign/core/TextInput";
import { FileAudio, Film, Upload } from "lucide-react";
import { t, type Key } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { changed, st, total, useChannel } from "./state.ts";
import { cancelAll, cancelItem, clearFinished, enqueue, importAnyway, queue, resume, retryItem, totals, type QItem, type QState } from "./uploads.ts";
import { batch, closePlan, pickAll, planImport, startImport, togglePick, type PlanRow } from "./batch.ts";
import { show } from "./messages.ts";
import { Moments } from "./moments.tsx";

/** the drag type that carries an asset id from the media pool to a lane */
export const ASSET_DRAG = "application/x-agentcut-asset";

const fileName = (p?: string) => (p || "").split(/[\\/]/).pop() || "";
/** a length as CapCut labels a thumbnail: m:ss */
const fmt = (s: number) => Math.floor(s / 60) + ":" + String(Math.round(s % 60)).padStart(2, "0");

const mb = (n: number) => (n / 2 ** 20).toFixed(n < 10 * 2 ** 20 ? 1 : 0);
const Q_TEXT: Record<QState, Key> = { waiting: "qWaiting", uploading: "qUploading", importing: "qImporting", done: "qDone", failed: "qFailed", held: "qHeld", cancelled: "qCancelled", duplicate: "qDuplicate" };

function QRow({ x }: { x: QItem }) {
  const s = x.state, text = s === "duplicate" ? t("qDuplicate", x.dupOf ?? "") : s === "failed" ? t("qFailed") + (x.error?.message ? ": " + x.error.message : "") : t(Q_TEXT[s]);
  return (
    <li className={"qitem " + s} data-name={x.name} data-state={s}>
      <div className="row"><span className="qname">{x.name}</span><span className="grow" /><span className="mut mono">{mb(s === "uploading" ? x.sent : x.size)}{s === "uploading" ? " / " + mb(x.size) : ""} MB</span></div>
      {s === "uploading" && <ProgressBar label={x.name} isLabelHidden max={x.size || 1} value={x.sent} />}
      <div className="row"><span className="mut qstate">{text}</span><span className="grow" />
        {s === "duplicate" && <Button size="sm" className="qanyway" label={t("qImportAnyway")} onClick={() => importAnyway(x)} />}
        {s === "failed" && <Button size="sm" className="qretry" label={x.path ? t("qRetryImport") : t("stRetry")} onClick={() => retryItem(x)} />}
        {(s === "waiting" || s === "uploading" || s === "held" || s === "duplicate" || s === "failed") && <Button size="sm" variant="ghost" className="qcancel" label={t("cancel")} onClick={() => cancelItem(x)} />}
      </div>
    </li>
  );
}

/** the import queue: a row per dropped file with its bytes and state, the whole queue's count and bytes, and its actions */
function Queue() {
  useChannel("queue");
  const list = queue();
  if (!list.length) return null;
  const s = totals();
  return (
    <div id="mqueue">
      <div className="row"><b>{t("qTitle", s.done, s.count)}</b><span className="grow" /><span className="mut mono">{mb(s.sent)} / {mb(s.size)} MB</span></div>
      {s.busy && <ProgressBar label={t("qTitle", s.done, s.count)} isLabelHidden max={s.size || 1} value={s.sent} />}
      <div className="row qact">
        {s.held && <Button size="sm" id="qresume" label={t("qResume")} onClick={resume} />}
        {(s.busy || s.held) && <Button size="sm" variant="ghost" id="qcancelall" label={t("qCancelAll")} onClick={cancelAll} />}
        {!s.busy && <Button size="sm" variant="ghost" id="qclear" label={t("qClear")} onClick={clearFinished} />}
      </div>
      <ul id="qlist">{list.map((x) => <QRow key={x.key} x={x} />)}</ul>
    </div>
  );
}

const P_TEXT: Record<string, Key> = { new: "pNew", in_project: "pInProject", duplicate: "pDuplicate", downloaded: "pDownloaded", unsupported: "pUnsupported", failed: "pFailed", imported: "pImported", skipped: "pSkipped" };
const rowText = (x: PlanRow) => t(P_TEXT[x.status] ?? "pFailed", x.status === "duplicate" ? x.duplicate_of ?? "" : x.asset ?? x.reason ?? "");

/** the plan of a folder or Drive import: a row per file with what happens to it; the new ones are ticked, and Import sends the ticked ones */
function Plan() {
  const p = batch.plan;
  if (!p) return null;
  const n = p.rows.filter((x) => x.status === "new" || x.status === "downloaded").length;
  return (
    <div id="mplan">
      <div className="row"><b>{t("planTitle", p.rows.length, n)}</b><span className="grow" />
        <Button size="sm" variant="ghost" id="pclose" label={t("planClose")} isDisabled={!!batch.job} onClick={closePlan} /></div>
      {p.truncated?.length ? <div className="mut">{t("planTruncated", p.truncated.join(", "))}</div> : null}
      <ul id="plist">{p.rows.map((x) => {
        const can = (x.status === "new" || x.status === "downloaded") && !batch.job;
        return (
          <li key={x.source + x.name} className={"prow " + x.status} data-name={x.name} data-status={x.status}>
            {can ? <CheckboxInput label={x.name} value={batch.picked.has(x.source)} onChange={(on: boolean) => togglePick(x.source, on)} />
              : <span className="qname">{x.name}</span>}
            <span className="grow" /><span className="mut mono">{x.bytes === null ? "" : mb(x.bytes) + " MB"}</span>
            <div className="mut pstate">{rowText(x)}</div>
          </li>
        );
      })}</ul>
      <div className="row qact">
        {n > 0 && <Button size="sm" variant="ghost" id="pall" label={t("planAll")} isDisabled={!!batch.job} onClick={pickAll} />}
        {n > 0 && <Button size="sm" variant="primary" id="pimport" label={t("planImport", batch.picked.size)} isDisabled={!batch.picked.size || batch.busy || !!batch.job} onClick={startImport} />}
      </div>
    </div>
  );
}

/** the Drive link box: nothing is read from Drive until its box is ticked */
function DriveForm() {
  const [link, setLink] = useState(""), [allow, setAllow] = useState(false);
  const go = (e: React.FormEvent) => {
    e.preventDefault();
    const l = link.trim();
    if (!l) return;
    if (!allow) { show("err", t("importNeedsNetwork")); return; }
    planImport({ drive: l, allow_network: true });
  };
  return (
    <form id="mdrive" className="col" onSubmit={go}>
      <div className="row">
        <TextInput htmlName="drive" size="sm" label={t("importDrive")} isLabelHidden placeholder={t("importDrive")} hasSpellCheck={false} value={link} onChange={setLink} width="100%" />
        <Button type="submit" size="sm" label={t("importPlanBtn")} isDisabled={batch.busy} />
      </div>
      <CheckboxInput id="mdrivenet" label={t("importNetwork")} value={allow} onChange={setAllow} />
    </form>
  );
}

export function Media() {
  const [path, setPath] = useState("");
  const assets = st.S ? Object.entries(st.S.timeline.assets) : [], q = st.mediaQuery.toLowerCase();
  const shown = assets.filter(([id, a]) => (!st.mediaKind || a.kind === st.mediaKind) && (!q || id.toLowerCase().includes(q) || fileName(a.path).toLowerCase().includes(q)));
  const hasFiles = (e: React.DragEvent) => !!e.dataTransfer && Array.prototype.includes.call(e.dataTransfer.types, "Files");
  const importPath = (e: React.FormEvent) => {
    e.preventDefault();
    const p = path.trim();
    if (p) planImport({ paths: [p] }); // a file or a folder: the plan shows what each file becomes before anything is imported
  };
  return (
    <div id="media" className="pbody" onDragOver={(e) => { if (hasFiles(e)) e.preventDefault(); }}
      onDrop={(e) => { if (!hasFiles(e)) return; e.preventDefault(); enqueue(Array.from(e.dataTransfer!.files)); }}>
      <TextInput id="msearch" type="search" size="sm" label={t("search")} isLabelHidden startIcon="search" placeholder={t("search")} value={st.mediaQuery} onChange={(v) => { st.mediaQuery = v; changed(); }} />
      <form id="mimport" className="row" onSubmit={importPath}>
        <TextInput htmlName="path" size="sm" label={t("importBtn")} isLabelHidden placeholder={t("importPath")} hasSpellCheck={false} value={path} onChange={setPath} width="100%" />
        <Button type="submit" size="sm" label={t("importPlanBtn")} isDisabled={batch.busy} />
      </form>
      <DriveForm />
      <Plan />
      <SegmentedControl id="mkind" label={t("mediaKind")} size="sm" value={st.mediaKind || "all"} onChange={(v) => { st.mediaKind = v === "all" ? "" : (v as typeof st.mediaKind); changed(); }}>
        <SegmentedControlItem value="all" label={t("kindAll")} />
        <SegmentedControlItem value="video" label={t("kindVideo")} />
        <SegmentedControlItem value="image" label={t("kindImage")} />
        <SegmentedControlItem value="audio" label={t("kindAudio")} />
        <SegmentedControlItem value="moments" label={t("kindMoments")} />
      </SegmentedControl>
      <Queue />
      {st.mediaKind === "moments" ? <Moments /> : <>
      <div className="drop mut">{ico(Upload)}<span>{t("dropHint")}</span></div>
      <div id="mlist">
        {!shown.length && <EmptyState isCompact icon={ico(Film)} title={t("noAssets")} />}
        {shown.map(([id, a]) => (
          <div key={id} className="asset" data-asset={id} draggable title={a.path} onDragStart={(e) => { e.dataTransfer.setData(ASSET_DRAG, id); e.dataTransfer.effectAllowed = "copy"; }}>
            <div className="athumb">
              {a.kind === "video" || a.kind === "image"
                ? <img src={st.firstPictureReady || !total() ? "/api/thumb/" + encodeURIComponent(id) + "?t=0.00&placeholder" : undefined} alt="" loading="lazy" fetchPriority="low" />
                : <div className="aicon">{ico(FileAudio)}</div>}
              <span className="akind">{a.kind}</span>
              {a.duration ? <span className="adur mono">{fmt(a.duration)}</span> : null}
            </div>
            <div className="aname">{fileName(a.path) || id}</div>
          </div>
        ))}
      </div>
      </>}
    </div>
  );
}
