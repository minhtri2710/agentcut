import { requestFrame } from "./frame.ts";
import { playRevision } from "./jobs.ts";
import { clearStateless } from "./messages.ts";
import { $, changed, findClip, refreshView, S, select, st } from "./state.ts";
import type { State } from "./types.ts";

export function setState(s: State) {
  if (st.S && s.revision < st.S.revision) return;
  st.S = s; clearStateless();
  // in and out marks past the end of a timeline that got shorter: an out mark there is the end again (none), an in mark at or past it goes, so Play and
  // the export never ask for a range outside the timeline
  const { a, b } = st.range;
  if ((a !== null && a >= s.duration) || (b !== null && b > s.duration)) st.range = { a: a !== null && a < s.duration ? a : null, b: b !== null && b <= s.duration ? b : null };
  refreshView();
  st.picked = st.picked.filter((id) => findClip(id));
  refillInsp();
  changed(); requestFrame(); playRevision(s.revision);
}

/** the inspector box after a new state or a saved draft: it shows the clip as the project has it, except while it holds a draft */
function refillInsp() {
  const c = st.sel && findClip(st.sel);
  if (!c) select(null);
  else if ($<HTMLTextAreaElement>("insp").value === st.inspBase) select(st.sel);
  else if (S().revision === st.inspSaved) st.inspSeen = JSON.stringify(c, null, 2); // typed on after Apply: this state is the draft's own save, not someone else's change
}

/** the box's draft was saved: `sent` is the text Apply read, at fill `fill`; `known`: nobody else had changed the clip since the draft began. The state with that revision may have reached the page before this answer, or comes later (setState) */
export function draftSaved(sent: string, fill: number, known: boolean, revision: number) {
  if (fill !== st.inspFill) return;
  st.inspBase = sent; st.inspSaved = known ? revision : 0;
  if (S().revision >= revision) refillInsp();
  changed();
}

export async function reloadState() {
  const r = await fetch("/api/state", { cache: "no-store" });
  const s = await r.json();
  if (!r.ok || !s.ok) throw s.error || new Error("Could not reload the project");
  setState(s);
}
