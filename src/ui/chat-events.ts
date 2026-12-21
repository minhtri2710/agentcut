// The chat agent's events from the server's stream (stream.ts), kept apart from the panel so the stream does not import its components.
import { forget } from "./audition.ts";
import { changed, st, statusChanged } from "./state.ts";
import type { Dict } from "./types.ts";

/** an event of the chat agent's run (the server's "chat" event): kept in the log; a user message starts a run, done ends it */
export function onChatEvent(e: Dict) {
  if (e.kind === "user") st.chat.busy = true;
  if (e.kind === "done") st.chat.busy = false;
  if (e.kind === "user" || e.kind === "done") statusChanged(); // the status line says when the agent edits alongside
  if (e.kind !== "session") st.chat.log.push(e);
  changed();
}
/** the batch a review-mode run waits on as the server has it (its "proposal" event, and GET /api/chat): proposal null once it is answered or expired.
 *  seq orders them, so a read that arrives after newer news (a resync sent before the stream's event) neither hides a newer edit nor brings back an answered one */
export function onProposal(n: Dict) {
  if (typeof n?.seq !== "number" || n.seq < st.chat.proposalSeq) return;
  const same = n.seq === st.chat.proposalSeq;
  st.chat.proposalSeq = n.seq;
  if (same) return;
  st.chat.proposal = n.proposal ?? null; st.chat.answering = false; forget(st.chat.proposal?.id); statusChanged(); changed();
}
/** this page's answer to edit id was confirmed: it no longer waits, whether or not the stream said so yet (newer news replaces it as usual) */
export function answered(id: string) {
  if (st.chat.proposal?.id !== id) return;
  st.chat.proposal = null; st.chat.answering = false; forget(); statusChanged(); changed();
}
/** the chat's mode as the server has it (its stream on each change and on connect, its answers): review on or off and whether a run goes on;
 *  seq orders them, so an answer that arrives after newer news changes nothing */
export function onChatMode(v: Dict) {
  if (typeof v.seq !== "number" || v.seq < st.chat.modeSeq) return;
  st.chat.modeSeq = v.seq; st.chat.review = !!v.review;
  if (typeof v.busy === "boolean" && v.busy !== st.chat.busy) { st.chat.busy = v.busy; statusChanged(); }
  changed();
}
