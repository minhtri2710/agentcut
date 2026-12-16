// Watching a whole version of the waiting edit (chat.tsx Proposal): each option, and the project as it is (k -1), is drawn by the server as a preview .mp4 with its
// length, loudness and output QA, and plays here with sound. One at a time on the server (a new one cancels the running one); a version whose edit was answered or
// expired is forgotten. The page keeps what each version answered, by proposal id and k.
import { api } from "./api.ts";
import { fail } from "./messages.ts";
import { changed, progressed, st } from "./state.ts";
import { onJobOf, onWaiting, settle } from "./jobs.ts";
import type { ApiError, Dict, Job } from "./types.ts";

export type Take = { job?: string; pct: number; url?: string; result?: Dict; error?: ApiError };
const takes = new Map<string, Take>();
const keyOf = (id: string, k: number) => id + "|" + k;
export const takeOf = (id: string, k: number): Take | undefined => takes.get(keyOf(id, k));

/** a version of the edit that waits (k: an option's index, or -1 for the project as it is), from the start or the stretch [start, end) */
export function watch(id: string, k: number, range?: { start: number; end: number }) {
  for (const [key, x] of takes) if (x.job && !x.url && !x.error) takes.set(key, { ...x, job: undefined, pct: 0, error: { code: "cancelled", message: "" } }); // the server cancels the running one
  takes.set(keyOf(id, k), { pct: 0 }); changed();
  api("/api/chat/audition", { id, alt: k, ...(range ?? {}) }).then((j) => {
    const x = takes.get(keyOf(id, k));
    if (!x || st.chat.proposal?.id !== id) return;
    x.job = j.id as string; settle(j as Job);
  }, (e: ApiError) => { takes.set(keyOf(id, k), { pct: 0, error: e }); changed(); if (e.code !== "not_found") fail(e); });
}

/** a reconnected stream reads the versions still drawn once: one that ended while the page was away must not stay busy for ever */
onWaiting(() => [...takes.values()].filter((x) => x.job && !x.url && !x.error).map((x) => x.job!));

/** the news of a version's job: progress, then its file or its error */
onJobOf((j: Job) => {
  if (j.kind !== "audition") return false;
  const hit = [...takes.entries()].find(([, x]) => x.job === j.id);
  if (!hit) return true;
  const [key, x] = hit;
  if (j.status === "running") { x.pct = Math.round(j.progress * 100); progressed(); return true; }
  if (j.status === "done") takes.set(key, { ...x, pct: 100, url: j.url, result: j.result });
  else takes.set(key, { pct: 0, error: j.status === "cancelled" ? { code: "cancelled", message: "" } : j.error });
  changed(); return true;
});

/** the edit that waited is answered or replaced: its versions are forgotten (the server removes the files) */
export function forget(keep?: string) { for (const key of [...takes.keys()]) if (!keep || !key.startsWith(keep + "|")) takes.delete(key); }
