// The Media tab's import queue: each dropped file is sent to media/ (POST /api/upload, with its byte progress), then imported (one import_media), in turn.
// The first import is at the page's revision, each next one at the revision the previous import returned (the page's own state may not show it yet).
// A file already in the project (same name, same size) waits for a choice before anything is sent. The first failure holds the files after it
// (Resume sends them); a file that was copied but not imported retries only its import, so a success is never sent twice. Cancel aborts a file
// still being sent (the server removes what it wrote) or one waiting; an import already asked for is not undone. Nothing in media/ is ever deleted.
import { api, appliedText, stamped } from "./api.ts";
import { t } from "./i18n.ts";
import { fail, show } from "./messages.ts";
import { $, queueChanged, st } from "./state.ts";
import type { ApiError } from "./types.ts";

export type QState = "waiting" | "uploading" | "importing" | "done" | "failed" | "held" | "cancelled" | "duplicate";
export type QItem = { key: number; file: File; name: string; size: number; sent: number; state: QState; path?: string; asset?: string; error?: ApiError; dupOf?: string; force?: boolean };

const items: QItem[] = [];
let running = false, revision: number | undefined, current: XMLHttpRequest | null = null, seq = 0;

export const queue = (): readonly QItem[] => items;
const fileName = (p?: string) => (p || "").split(/[\\/]/).pop() || "";

/** files dropped on the Media tab join the queue */
export function enqueue(files: File[]) {
  for (const f of files) items.push({ key: ++seq, file: f, name: f.name, size: f.size, sent: 0, state: "waiting" });
  queueChanged(); pump();
}

/** the asset this file is a copy of: one whose file has the same name (or the name media/ gives a second copy, name-1) and the same size */
async function duplicateOf(x: QItem): Promise<string | undefined> {
  const dot = x.name.lastIndexOf("."), stem = (dot > 0 ? x.name.slice(0, dot) : x.name).toLowerCase(), ext = dot > 0 ? x.name.slice(dot).toLowerCase() : "";
  const same = (n: string) => { n = n.toLowerCase(); return n === x.name.toLowerCase() || (n.startsWith(stem + "-") && n.endsWith(ext) && /^\d+$/.test(n.slice(stem.length + 1, n.length - ext.length))); };
  for (const [id, a] of Object.entries(st.S?.timeline.assets ?? {})) {
    if (!same(fileName(a.path))) continue;
    const r = await fetch("/media/" + encodeURIComponent(id), { headers: { range: "bytes=0-0" } }).catch(() => null);
    const total = Number(/\/(\d+)$/.exec(r?.headers.get("content-range") ?? "")?.[1]);
    r?.body?.cancel();
    if (total === x.size) return id;
  }
  const twin = items.find((y) => y !== x && y.key < x.key && y.state !== "cancelled" && y.name === x.name && y.size === x.size && y.file.lastModified === x.file.lastModified);
  return twin ? twin.name : undefined;
}

async function pump() {
  if (running) return;
  running = true;
  for (let x: QItem | undefined; (x = items.find((i) => i.state === "waiting")); ) {
    if (!x.force && !x.path) {
      const d = await duplicateOf(x);
      if (x.state !== "waiting") continue; // cancelled meanwhile
      if (d) { x.state = "duplicate"; x.dupOf = d; queueChanged(); continue; }
    }
    if (!(await run(x)) && x.state === "failed") { hold(x); break; }
  }
  running = false; queueChanged();
}

/** the files after a failure wait, shown as held, until Resume; the message names them */
function hold(x: QItem) {
  const rest = items.filter((y) => y.key > x.key && y.state === "waiting");
  for (const y of rest) y.state = "held";
  if (rest.length) $("msg").textContent += t("notUploaded", rest.map((y) => y.name).join(", "));
  queueChanged();
}

async function run(x: QItem): Promise<boolean> {
  if (!x.path) {
    x.state = "uploading"; x.sent = 0; x.error = undefined; queueChanged();
    const r = await send(x);
    if (r.aborted) { x.state = "cancelled"; x.sent = 0; queueChanged(); return false; }
    if (!r.path) { x.state = "failed"; x.error = r.error; fail(r.error!); return false; }
    x.path = r.path; x.sent = x.size;
  }
  x.state = "importing"; x.error = undefined; queueChanged();
  const label = "import " + x.name, list = [{ op: "import_media", path: x.path }];
  const at = revision !== undefined && st.S && revision > st.S.revision ? revision : undefined; // the page may not show the last import yet
  try {
    const r = await (at === undefined ? stamped("/api/ops", { ops: list, label }) : api("/api/ops", { ops: list, label, revision: at }));
    show("ok", appliedText(r));
    revision = r.revision; x.asset = r.results?.[0]?.asset; x.state = "done"; queueChanged();
    return true;
  } catch (e) { x.state = "failed"; x.error = e as ApiError; fail(e as ApiError); return false; }
}

/** the file's bytes to /api/upload, with progress; resolves with its path in media/, the server's error, or aborted */
function send(x: QItem): Promise<{ path?: string; error?: ApiError; aborted?: boolean }> {
  return new Promise((ok) => {
    const r = (current = new XMLHttpRequest());
    r.open("POST", "/api/upload?name=" + encodeURIComponent(x.name));
    r.setRequestHeader("content-type", "application/octet-stream");
    r.upload.onprogress = (e) => { x.sent = e.loaded; queueChanged(); };
    r.onload = () => {
      current = null;
      let j: { ok?: boolean; path?: string; error?: ApiError };
      try { j = JSON.parse(r.responseText); } catch { j = { error: { code: "bad_response", message: r.status + " " + r.statusText } }; }
      ok(j.ok && j.path ? { path: j.path } : { error: j.error || { message: "upload failed" } });
    };
    r.onerror = () => { current = null; ok({ error: { code: "offline", message: t("uploadOffline") } }); };
    r.onabort = () => { current = null; ok({ aborted: true }); };
    r.send(x.file);
  });
}

/** stop one file: one being sent is aborted, one waiting (or held, or a duplicate) is dropped; an import already asked for goes on */
export function cancelItem(x: QItem) {
  if (x.state === "uploading") current?.abort();
  else if (x.state === "waiting" || x.state === "held" || x.state === "duplicate" || x.state === "failed") { x.state = "cancelled"; queueChanged(); }
}
export function cancelAll() { for (const x of items) if (x.state !== "uploading") cancelItem(x); const up = items.find((x) => x.state === "uploading"); if (up) cancelItem(up); }
/** a failed file again: its import only, when its bytes are already in media/ */
export function retryItem(x: QItem) { if (x.state === "failed") { x.state = "waiting"; queueChanged(); pump(); } }
/** the held files, and the failed one that held them, go on */
export function resume() { for (const x of items) if (x.state === "held" || x.state === "failed") x.state = "waiting"; queueChanged(); pump(); }
/** a duplicate is imported after all: a second copy in media/ (name-1), a new asset */
export function importAnyway(x: QItem) { if (x.state === "duplicate") { x.state = "waiting"; x.force = true; queueChanged(); pump(); } }
/** the finished rows (imported, cancelled) leave the list */
export function clearFinished() { for (let i = items.length - 1; i >= 0; i--) if (items[i].state === "done" || items[i].state === "cancelled") items.splice(i, 1); queueChanged(); }

/** the whole queue: files imported of those not cancelled, bytes sent of their bytes */
export function totals() {
  const live = items.filter((x) => x.state !== "cancelled");
  return { done: live.filter((x) => x.state === "done").length, count: live.length, sent: live.reduce((n, x) => n + x.sent, 0), size: live.reduce((n, x) => n + x.size, 0),
    busy: live.some((x) => x.state === "waiting" || x.state === "uploading" || x.state === "importing"), held: live.some((x) => x.state === "held" || x.state === "failed") };
}
