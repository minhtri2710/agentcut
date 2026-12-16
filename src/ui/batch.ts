// The Media tab's import of a folder (or several paths) or a public Google Drive folder: the server's plan first (every file, what would happen to it,
// why one is left out), then the import of the files the person keeps ticked, as one job in the task center (cancel there). Drive is read only after
// the person ticks the box that lets the server reach drive.google.com. The import lands at the revision the plan was read at: a project that
// changed meanwhile is a conflict, and the plan is read again.
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { fail, show } from "./messages.ts";
import { changed, st } from "./state.ts";
import { onJobOf, settle } from "./jobs.ts";
import type { Dict, Job } from "./types.ts";

export type PlanRow = { source: string; name: string; bytes: number | null; status: string; asset?: string; duplicate_of?: string; reason?: string };
export const batch = {
  plan: null as null | { rows: PlanRow[]; revision: number; truncated?: string[]; ask: Dict },
  picked: new Set<string>(),
  busy: false, // a plan or an import is being asked for
  job: null as string | null,
};
const offered = (r: PlanRow) => r.status === "new" || r.status === "downloaded";

/** read the plan of `ask` ({paths} or {drive, allow_network}) */
export function planImport(ask: Dict) {
  if (batch.busy) return;
  batch.busy = true; changed();
  api("/api/import/plan", ask).then((r) => {
    batch.plan = { rows: r.items as PlanRow[], revision: r.revision as number, truncated: r.truncated as string[] | undefined, ask };
    batch.picked = new Set(batch.plan.rows.filter(offered).map((x) => x.source));
  }, fail).finally(() => { batch.busy = false; changed(); });
}

export function togglePick(source: string, on: boolean) { if (on) batch.picked.add(source); else batch.picked.delete(source); changed(); }
export function pickAll() { if (batch.plan) batch.picked = new Set(batch.plan.rows.filter(offered).map((x) => x.source)); changed(); }
export function closePlan() { batch.plan = null; batch.picked.clear(); changed(); }

/** import the ticked files of the plan as a job; its end shows each file's outcome in the plan */
export function startImport() {
  const p = batch.plan;
  if (!p || batch.busy || batch.job || !batch.picked.size) return;
  batch.busy = true; changed();
  api("/api/import", { ...p.ask, select: [...batch.picked], revision: p.revision }).then((j) => { batch.job = j.id as string; settle(j as Job); },
    (e) => { fail(e); if (e.code === "conflict") planImport(p.ask); }).finally(() => { batch.busy = false; changed(); });
}

/** the import job's news (jobs.ts onJob): its end fills the plan with what happened */
onJobOf(importEvent);
function importEvent(j: Job): boolean {
  if (j.id !== batch.job) return false;
  if (j.status === "running") return true;
  batch.job = null;
  if (j.status === "done" && j.result) {
    const r = j.result as Dict;
    if (batch.plan) { batch.plan.rows = r.items as PlanRow[]; batch.plan.revision = r.revision as number; batch.picked.clear(); }
    show("ok", t("importDone", r.imported as number, r.revision as number, (r.items as PlanRow[]).filter((x) => x.status !== "imported" && x.status !== "in_project").length));
  } else if (j.status === "failed") fail(j.error!);
  else show("ok", t("taskCancelled", t("taskImport")));
  changed();
  return true;
}
