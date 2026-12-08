import { requestFrame } from "./frame.ts";
import { clearStateless } from "./messages.ts";
import { $, changed, findClip, refreshView, select, st } from "./state.ts";
import type { State } from "./types.ts";

export function setState(s: State) {
  if (st.S && s.revision < st.S.revision) return;
  st.S = s; clearStateless();
  refreshView();
  st.picked = st.picked.filter((id) => findClip(id));
  const c = st.sel && findClip(st.sel);
  if (!c) select(null);
  else if ($<HTMLTextAreaElement>("insp").value === st.inspBase) select(st.sel);
  changed(); requestFrame();
}

export async function reloadState() {
  const r = await fetch("/api/state", { cache: "no-store" });
  const s = await r.json();
  if (!r.ok || !s.ok) throw s.error || new Error("Could not reload the project");
  setState(s);
}
