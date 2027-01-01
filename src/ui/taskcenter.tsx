// The task center: a header button with the number of running jobs, opening the list of this page's background tasks (export, prepare, play, import, portable copy) and
// the ones other pages run. Each running task shows its progress; one this page started can be cancelled (a Play is left with Stop instead). An
// ended one shows its outcome: the file it wrote, or why it did not, with Retry. Cancelling an export after its file is written keeps the file.
import { Button } from "@astryxdesign/core/Button";
import { Popover } from "@astryxdesign/core/Popover";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { ListTodo } from "lucide-react";
import { useState } from "react";
import { t, type Key } from "./i18n.ts";
import { cancelTask, startPrepare, startRender, stopPlay } from "./jobs.ts";
import { ico } from "./kit.tsx";
import { Storage } from "./storage.tsx";
import { st, useChannel } from "./state.ts";
import { dismiss, runningCount, tasks, type Task } from "./tasks.ts";
import type { Dict } from "./types.ts";

const KIND: Record<Task["kind"], Key> = { export: "taskExport", prepare: "taskPrepare", play: "taskPlay", import: "taskImport", package: "taskPackage", moments: "taskMoments", shorts: "taskShorts", follow: "taskFollow" };

function outcome(x: Task): string {
  if (x.status === "running") return x.cancelling ? t("taskCancelling") : t("taskRunning", Math.round(x.progress * 100));
  if (x.status === "done") return x.result?.qa_error && /cancelled/.test(String(x.result.qa_error)) ? t("taskDoneKept") : t("taskDone");
  if (x.status === "cancelled") return t("taskCancelledShort");
  return x.error?.message || t("taskFailed");
}

function Row({ x }: { x: Task }) {
  const file = x.status === "done" && x.kind === "export" && x.url ? String(x.result?.output ?? "").split(/[\\/]/).pop() : "";
  const folder = x.status === "done" && (x.kind === "package" || x.kind === "shorts") ? String(x.result?.output ?? "") : ""; // a folder: shown by its path, there is nothing to download
  const left = x.kind === "package" && x.status === "done" ? (x.result?.omitted ?? []).length : 0;
  // a retry asks anew: a prepare carries no download consent (a missing model opens the dialog again), an export waits for the one running
  const retry = x.owned && (x.kind === "export" || x.kind === "prepare") && (x.status === "failed" || x.status === "cancelled"); // an import is planned again in the Media tab
  return (
    <li className={"task " + x.status} data-id={x.id} data-kind={x.kind} data-status={x.status}>
      <div className="row"><b>{t(KIND[x.kind])}</b>{!x.owned && <span className="mut">{t("taskOther")}</span>}<span className="grow" />
        <span className="mut tstate">{outcome(x)}</span></div>
      {x.status === "running" && <ProgressBar label={t(KIND[x.kind])} isLabelHidden max={1} value={x.progress} />}
      {file && <a className="tfile" href={x.url} download={file}>{file}</a>}
      {folder && <div className="mut tfolder mono">{folder}</div>}
      {left > 0 && <div className="mut tomit">{t("pkgOmitted", left, (x.result!.omitted as Dict[]).slice(0, 3).map((o) => o.name + ": " + o.reason).join("; "))}</div>}
      <div className="row tact">
        {x.status === "running" && x.owned && x.kind !== "play" && <Button size="sm" className="tcancel" label={t("cancel")} isDisabled={!!x.cancelling} onClick={() => cancelTask(x.id)} />}
        {x.status === "running" && x.owned && x.kind === "play" && <Button size="sm" className="tstop" label={t("stop")} onClick={stopPlay} />}
        {retry && <Button size="sm" className="tretry" label={t("stRetry")} isDisabled={x.kind === "export" ? st.rendering : !!st.prep} onClick={() => { if (x.kind === "export" ? !startRender(x.opts) : !startPrepare()) return; dismiss(x.id); }} />}
        {x.status !== "running" && <Button size="sm" variant="ghost" className="tdismiss" label={t("taskDismiss")} onClick={() => dismiss(x.id)} />}
      </div>
    </li>
  );
}

export function TaskCenter() {
  useChannel("jobs");
  const list = tasks(), n = runningCount(), [opened, setOpened] = useState(0); // how often the panel was opened: its content stays mounted while it is closed, so Storage is made anew each time to read the sizes as they are
  return (
    <Popover label={t("tasks")} width={340} onOpenChange={(o) => { if (o) setOpened((x) => x + 1); }} content={
      <div id="taskpanel">
        <div className="ihead">{t("tasks")}</div>
        {list.length ? <ul id="tasklist">{list.map((x) => <Row key={x.id} x={x} />)}</ul> : <div className="mut">{t("taskNone")}</div>}
        {opened > 0 && <Storage key={opened} />}
      </div>
    }>
      <Button id="tasksb" size="sm" variant="ghost" icon={ico(ListTodo)} label={n ? t("tasksRunning", n) : t("tasks")} tooltip={t("tasksTitle")} />
    </Popover>
  );
}
