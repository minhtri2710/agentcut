import { requestFrame } from "./frame.ts";
import { playRevision } from "./jobs.ts";
import { clearStateless } from "./messages.ts";
import { $, changed, findClip, refreshView, select, st } from "./state.ts";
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
  const c = st.sel && findClip(st.sel);
  if (!c) select(null);
  else if ($<HTMLTextAreaElement>("insp").value === st.inspBase) select(st.sel);
  changed(); requestFrame(); playRevision(s.revision);
}

export async function reloadState() {
  const r = await fetch("/api/state", { cache: "no-store" });
  const s = await r.json();
  if (!r.ok || !s.ok) throw s.error || new Error("Could not reload the project");
  setState(s);
}
