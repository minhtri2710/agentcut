import { droppedNote, fail, NO_STATE, show } from "./messages.ts";
import { t } from "./i18n.ts";
import { st } from "./state.ts";
import { writeEnded, writeStarted } from "./status.ts";
import type { Dict, Op } from "./types.ts";

/** the requests that change project.json: the status line counts them (saving, saved, conflict, not saved) */
const WRITES = new Set(["/api/ops", "/api/undo", "/api/redo"]);
/** reads the project again after a write with no answer; the editor sets it (sync.ts reaches this module through jobs.ts, so it is not imported here) */
let reconcile = () => {};
export const onUnconfirmedWrite = (f: () => void) => { reconcile = f; };

/** POST JSON; resolves with the body when it says ok, rejects with its error. A request with no answer rejects with code "offline": it may have reached
 *  the server or not, so a write is never said to be unsaved. It is "unconfirmed": the page reads the project again (reconcile) to show what is saved,
 *  and nothing is sent again by itself. */
export function api(path: string, body?: Dict): Promise<Dict> {
  const write = WRITES.has(path);
  if (write) writeStarted();
  const p = fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
    .then((r) => r.json(), (e: Error) => {
      if (write) reconcile();
      throw { code: "offline", message: t(write ? "offlineWrite" : "offlineCall", e.message) };
    })
    .then((j) => { if (!j.ok) throw j.error || { message: "request failed" }; return j; });
  if (write) p.then(() => writeEnded(null), (e) => writeEnded(e));
  return p;
}

/** POST carrying the revision this page shows: if an agent saved meanwhile the server answers "conflict". Before the first state there is no revision: rejects with NO_STATE and sends nothing. */
export function stamped(path: string, body: Dict): Promise<Dict> {
  return st.S ? api(path, { ...body, revision: st.S.revision }) : Promise.reject(NO_STATE);
}

/** the message an applied batch shows: its revision, the errors that remain, and what the history cap deleted */
export const appliedText = (r: Dict) => t("applied", r.revision) + (r.errors ? t("errorsRemain", r.errors) : "") + droppedNote(r);

/** every edit goes out stamped. Resolves undefined when the edit failed (the error is shown). */
/** revision: the one the edit was computed from, when that is not the page's current one (an answer the server measured at a revision) */
export function ops(list: Op[], label?: string, revision?: number, why?: string): Promise<Dict | undefined> {
  return (revision === undefined ? stamped("/api/ops", { ops: list, label, why }) : api("/api/ops", { ops: list, label, revision, why })).then((r): Dict | undefined => {
    show("ok", appliedText(r));
    return r;
  }, (e) => { fail(e); return undefined; });
}
