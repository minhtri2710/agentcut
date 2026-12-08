import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { api } from "./api.ts";
import { clipWords } from "./edits.ts";
import { t } from "./i18n.ts";
import { browserKey } from "./keyboard.ts";
import { fail, show } from "./messages.ts";
import { changed, st } from "./state.ts";
import type { ApiError, Clip } from "./types.ts";
import { seek } from "./viewer.tsx";

type Cut = { start: number; end: number; clip: string };
type Item = { id: string; label: string; saved_s: number; previews?: Cut[]; stale?: boolean; verdict?: "accepted" | "skipped" | "stale" };
type Row = { id: string; summary: string; author: string; items: Item[] };
let data: { revision: number; proposals: Row[] } | undefined, fetchId = 0;
let busy = false;
let current: (Cut & { revision: number }) | undefined;
let words: ReturnType<typeof clipWords> | undefined;
let reading = false;
export const pending = () => data?.proposals.reduce((n, r) => n + r.items.filter((i) => !i.verdict).length, 0) ?? 0;

export function refreshProposals() {
  const id = ++fetchId;
  fetch("/api/proposals").then((r) => r.json()).then((r) => {
    if (id !== fetchId) return;
    if (!r.ok) throw r.error;
    data = r; changed();
  }).catch((e: ApiError) => { if (id === fetchId && st.tab === "proposals") fail(e); });
}

function act(row: Row, verdict: "accept" | "skip", item?: Item) {
  if (busy || !st.S || data?.revision !== st.S.revision) return;
  busy = true; changed();
  api("/api/proposals/" + verdict, { id: row.id, revision: data.revision, ...(item && { items: [item.id] }) }).then((r) => {
    show("ok", t("proposalDone", (r.accepted ?? r.skipped ?? []).length, (r.stale ?? []).length));
    if (r.lesson_warning) show("err", r.lesson_warning);
  }, (e: ApiError) => fail(e)).finally(() => { busy = false; refreshProposals(); changed(); });
}

function clipFor(cut: Cut) {
  return st.S?.timeline.tracks.flatMap((tr) => tr.clips).find((c) => c.id === cut.clip);
}
function jump(cut: Cut, edge: "start" | "end") {
  if (current?.revision !== st.S?.revision || current?.start !== cut.start || current?.end !== cut.end || current?.clip !== cut.clip) {
    words = undefined; reading = false; current = { ...cut, revision: st.S!.revision };
    const clip = clipFor(cut);
    if (clip?.asset && ["video", "audio"].includes(clip.type)) read(clip, current, true);
  }
  seek(cut[edge]);
}
function read(c: Clip, cut: Cut, cachedOnly = false) {
  if (!cachedOnly) { reading = true; changed(); }
  api("/api/transcript", { asset: c.asset, cached_only: cachedOnly }).then((r) => {
    if (current === cut && r.words) words = clipWords(c, r.words);
  }, (e: ApiError) => { if (!cachedOnly && current === cut) fail(e); }).finally(() => {
    if (current === cut) { if (!cachedOnly) reading = false; changed(); }
  });
}

export function Proposals() {
  const [focus, setFocus] = useState("");
  useEffect(refreshProposals, []);
  const sync = data?.revision === st.S?.revision, disabled = busy || !sync;
  const selected = data?.proposals.flatMap((row) => row.items.map((item) => ({ row, item }))).find(({ row, item }) => row.id + "/" + item.id === focus);
  const cut = current?.revision === st.S?.revision ? current : undefined, c = cut && clipFor(cut);
  const context = (edge: "start" | "end") => cut && words?.filter((w) => w.on && w.t1 >= cut[edge] - 2 && w.t0 <= cut[edge] + 2).map((w) => w.text).join(" ");
  return <div id="proposals" className="pbody" onKeyDown={(e) => {
    if (!e.shiftKey || browserKey(e) || e.repeat || !selected || selected.item.verdict || disabled) return;
    if (e.key === "P" && selected.item.previews?.[0]) jump(selected.item.previews[0], "start");
    else if (e.key === "A") act(selected.row, "accept", selected.item);
    else if (e.key === "S") act(selected.row, "skip", selected.item);
    else return;
    e.preventDefault();
  }}>
    <div className="mut" role="status">{data ? (sync ? t("proposalCount", pending()) : t("proposalSync")) : t("proposalSync")}</div>
    <div className="mut">{t("proposalKeys")}</div>
    {cut && sync && <aside className="proposal-card" aria-label={t("proposalContext")}>
      <strong>{t("proposalContext")}</strong>
      {words ? <><p>{t("proposalStart")} · {context("start") || "—"}</p><p>{t("proposalEnd")} · {context("end") || "—"}</p></>
        : c?.asset && ["video", "audio"].includes(c.type) ? <Button size="sm" label={t("txGo")} isLoading={reading} onClick={() => read(c, cut)} /> : <div className="mut">—</div>}
    </aside>}
    {data?.proposals.map((row) => <section key={row.id} className="proposal-card" aria-label={row.summary}>
      <strong>{row.summary}</strong><div className="mut">{row.author}</div>
      {row.items.some((i) => !i.verdict) && <Button size="sm" variant="primary" label={t("proposalAcceptAll")} isDisabled={disabled} onClick={() => act(row, "accept")} />}
      <ul>{row.items.map((item) => <li key={item.id} onFocus={() => setFocus(row.id + "/" + item.id)}>
        <strong>{item.label}</strong><div className="mut">{t("proposalSaved", +item.saved_s.toFixed(2))}{item.verdict || item.stale ? " · " + t(item.verdict === "accepted" ? "proposalAccepted" : item.verdict === "skipped" ? "proposalSkipped" : "proposalStale") : ""}</div>
        {!item.verdict && <>
          {item.previews?.map((cut, idx) => <div key={idx} className="proposal-buttons">
            <Button size="sm" label={t("proposalStart") + " " + cut.start.toFixed(2)} isDisabled={!sync} onClick={() => jump(cut, "start")} />
            {cut.start !== cut.end && <Button size="sm" label={t("proposalEnd") + " " + cut.end.toFixed(2)} isDisabled={!sync} onClick={() => jump(cut, "end")} />}
          </div>)}
          <div className="proposal-buttons">
            <Button size="sm" label={t("proposalAccept")} aria-keyshortcuts="Shift+A" isDisabled={disabled} onClick={() => act(row, "accept", item)} />
            <Button size="sm" label={t("proposalSkip")} aria-keyshortcuts="Shift+S" isDisabled={disabled} onClick={() => act(row, "skip", item)} />
          </div>
        </>}
      </li>)}</ul>
    </section>)}
  </div>;
}
