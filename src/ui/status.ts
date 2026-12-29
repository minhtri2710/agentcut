// The workspace status: whether the project is saved, being saved, refused (conflict) or not saved (failure), whether the page still hears the
// server (offline, reconnecting), and what the preview is doing. Writes are counted in api.ts, the event stream in stream.ts, frame requests in
// frame.ts; the jobs (prepare, render, play) are read from st. The header's status line draws statusOf().
import { t } from "./i18n.ts";
import { st, statusChanged } from "./state.ts";
import { prepareText } from "./text.ts";
import type { ApiError } from "./types.ts";

export type Link = "live" | "reconnecting" | "offline";
let writes = 0, writeErr: ApiError | null = null, streamErr: ApiError | null = null, link: Link = "live";
let previewBusy = false, previewShown = false, previewTimer = 0, previewErr: ApiError | null = null;
/** a frame that answers within this long never shows "Updating preview": the line does not flash on every seek */
const PREVIEW_QUIET_MS = 400;

/** a project write (an edit, undo, redo) left; ended with its error, or null when it was saved */
export function writeStarted() { writes++; statusChanged(); }
export function writeEnded(e: ApiError | null) { writes--; writeErr = e; statusChanged(); }
/** the event stream: open (live), dropped (the browser reconnects), closed for good, or a named error (the server could not read the project) */
export function setLink(l: Link) { if (link !== l) { link = l; statusChanged(); } }
export function setStreamError(e: ApiError | null) { if (streamErr !== e) { streamErr = e; statusChanged(); } }
/** a frame request in flight or not; the last frame's error, null when a picture came */
export function setPreviewBusy(b: boolean) {
  if (previewBusy === b) return;
  previewBusy = b; clearTimeout(previewTimer);
  if (b) previewTimer = window.setTimeout(() => { previewShown = true; statusChanged(); }, PREVIEW_QUIET_MS);
  else if (previewShown) { previewShown = false; statusChanged(); }
}
export function setPreviewError(e: ApiError | null) { if (previewErr !== e) { previewErr = e; statusChanged(); } }
export const writeError = () => writeErr;
export const clearWriteError = () => { writeErr = null; statusChanged(); };

export type Tone = "ok" | "busy" | "warn" | "err";
/** what the line says: the save state, then what the preview and the jobs do (none when idle). act: the recovery a button offers */
export type Part = { id: string; tone: Tone; text: string; title?: string; act?: "reload" | "details" | "reconnect" | "prepare" | "retryPreview" };

export function saveState(): Part {
  if (streamErr) return { id: "unreadable", tone: "err", text: t("stUnreadable"), title: streamErr.message, act: "reconnect" };
  if (link === "offline") return { id: "offline", tone: "err", text: t("stOffline"), act: "reconnect" };
  if (link === "reconnecting") return { id: "reconnecting", tone: "warn", text: t("stReconnecting"), act: "reconnect" };
  if (writes > 0) return { id: "saving", tone: "busy", text: t("stSaving") };
  if (writeErr && writeErr.code === "conflict") return { id: "conflict", tone: "warn", text: t("stConflict"), title: writeErr.message, act: "reload" };
  if (writeErr && writeErr.code === "offline") return { id: "unconfirmed", tone: "warn", text: t("stUnconfirmed"), title: writeErr.message, act: "reload" }; // no answer: maybe saved, maybe not
  if (writeErr) return { id: "failed", tone: "err", text: t("stFailed"), title: writeErr.message, act: "details" };
  return { id: "saved", tone: "ok", text: t("stSaved"), title: st.S ? t("stSavedTitle", st.S.revision) : undefined };
}

export function activity(): Part | null {
  if (st.chat.proposal) return { id: "agent-review", tone: "warn", text: t("agentWaits") };
  if (st.chat.busy) return { id: "agent", tone: "busy", text: t("agentRunning") };
  if (st.prep) return { id: "preparing", tone: "busy", text: st.prep === "starting" ? t("preparing") : prepareText(st.prep) };
  if (previewErr && previewErr.code === "not_prepared") return { id: "needs-prepare", tone: "warn", text: t("stNeedsPrepare"), title: previewErr.message, act: "prepare" };
  if (st.smoothMissing) return { id: "smooth-missing", tone: "warn", text: t("stSmoothMissing"), title: t("stSmoothMissingTitle"), act: "prepare" };
  if (st.rendering) return { id: "rendering", tone: "busy", text: t("stRendering", Math.round((st.out?.progress ?? 0) * 100)) };
  if (st.play) return { id: "play-prep", tone: "busy", text: st.play.pct === null ? t("stPlayPrep") : t("stPlayPrepPct", st.play.pct) };
  if (st.playing && st.starved) return { id: "starved", tone: "warn", text: t("stStarved") };
  if (previewErr) return { id: "preview-failed", tone: "err", text: t("stPreviewFailed"), title: previewErr.message, act: "retryPreview" };
  if (previewShown) return { id: "preview", tone: "busy", text: t("stPreview") };
  return null;
}
