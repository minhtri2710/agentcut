import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Play, Scissors, Square } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "./api.ts";
import { piecesOf } from "./edits.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { droppedNote, fail, show } from "./messages.ts";
import { changed, S, trackOf } from "./state.ts";
import { dur, num, start } from "./time.ts";
import type { ApiError, Clip } from "./types.ts";
import { seek } from "./viewer.tsx";

// The rough cut of the selected clip: the server's suggest_cuts as a list, each cut heard and accepted or left in, and the accepted ones applied as one
// rough_cut at the revision the list was read at. Nothing is changed before that.

type Kind = "filler" | "silence" | "take";
type Cut = { cut: number; kind: Kind; start: number; end: number; text?: string; reason?: "restart" | "repeat" | "correction" | "stutter"; pause_seconds?: number; confidence: string; approximate?: boolean; within?: number };
type Left = { kind: Kind; start: number; end: number; text?: string; code: "no_pause" | "words_in_quiet" | "whole_clip" };
type List = { revision: number; list: string; cuts: Cut[]; not_proposed: Left[] };
type View = { clip: string; busy: boolean; data?: List; picked: Set<number>; stale?: boolean; applying?: boolean; playing?: string };

const KINDS = ["filler", "silence", "take"] as const;
const KIND = { filler: "rcKind_filler", silence: "rcKind_silence", take: "rcKind_take" } as const;
const REASON = { restart: "txRestart", repeat: "txRepeat", correction: "txCorrection", stutter: "txStutter" } as const;
const NOT = { no_pause: "rcNot_no_pause", words_in_quiet: "rcNot_words_in_quiet", whole_clip: "rcNot_whole_clip" } as const;
/** timeline seconds of sound heard on each side of a cut */
const AROUND = 1.5;
/** a cut the person should hear first: it starts left in */
const doubtful = (c: Cut) => !!c.approximate || c.confidence === "low";

let view: View | null = null, player: HTMLAudioElement | null = null;
export const roughOf = (clip: string) => (view?.clip === clip ? view : null);

function hush() {
  player?.pause(); player = null;
  if (view) view.playing = undefined;
}
function close() {
  hush(); view = null; changed();
}

export function suggestCuts(clip: string) {
  hush();
  const mine: View = view = { clip, busy: true, picked: new Set() };
  changed();
  api("/api/suggest-cuts", { id: clip }).then((r) => {
    if (view !== mine) return;
    mine.busy = false; mine.data = r as unknown as List;
    mine.picked = new Set(mine.data.cuts.filter((c) => !doubtful(c)).map((c) => c.cut));
    changed();
  }, (e: ApiError) => { if (view === mine) close(); fail(e); });
}

/** a cut that a ticked take holds goes with that take, ticked or not */
const holder = (v: View, c: Cut) => (c.within !== undefined && v.picked.has(c.within) ? c.within : undefined);
const goes = (v: View) => v.data!.cuts.filter((c) => v.picked.has(c.cut) || holder(v, c) !== undefined);
/** timeline seconds the cuts that go take out, what they share counted once */
function saved(cuts: readonly Cut[]) {
  let total = 0, to = 0;
  for (const c of [...cuts].sort((a, b) => a.start - b.start)) { total += Math.max(0, c.end - Math.max(c.start, to)); to = Math.max(to, c.end); }
  return total;
}

/** the source ranges the clip and its pieces play between these timeline seconds */
function sources(c: Clip, from: number, to: number): [number, number][] {
  return piecesOf(trackOf(c.id)!.clips, c).flatMap((x): [number, number][] => {
    const speed = Number(x.speed ?? 1) || 1, a = Math.max(from, start(x)), b = Math.min(to, start(x) + dur(x));
    const src = (at: number) => num(x.in || 0) + (at - start(x)) * speed;
    return b - a > 1e-3 ? [[src(a), src(b)]] : [];
  });
}

function hear(c: Clip, key: string, ranges: [number, number][]) {
  const was = view!.playing;
  hush();
  if (was !== key && ranges.length) {
    const audio = player = new Audio("/api/listen/" + encodeURIComponent(c.asset!) + "?" + ranges.map(([s, e]) => "s=" + s.toFixed(3) + "&e=" + e.toFixed(3)).join("&"));
    view!.playing = key;
    const over = () => { if (player === audio) { hush(); changed(); } };
    audio.onended = over; audio.onerror = over;
    audio.play().catch(over);
  }
  changed();
}

function apply(v: View) {
  const n = goes(v).length;
  hush(); v.applying = true; changed();
  api("/api/ops", { ops: [{ op: "rough_cut", id: v.clip, list: v.data!.list, cuts: [...v.picked].sort((a, b) => a - b) }], label: "rough cut of " + v.clip, revision: v.data!.revision }).then((r) => {
    const res = (r.results as { removed_seconds: number }[])[0]!;
    if (view === v) view = null;
    show("ok", t("rcApplied", n, res.removed_seconds.toFixed(1)) + droppedNote(r));
    changed();
  }, (e: ApiError) => {
    v.applying = false;
    if (e.code === "conflict" || e.code === "stale_list") v.stale = true; else fail(e);
    changed();
  });
}

const clock = (s: number) => Math.floor(s / 60) + ":" + (s % 60).toFixed(1).padStart(4, "0");
const span = (c: { start: number; end: number }) => clock(c.start) + "–" + clock(c.end);
const why = (c: Cut) => c.kind === "filler" ? t("rcWhy_filler") : c.kind === "silence" ? t("rcWhy_silence", c.pause_seconds!.toFixed(1)) : t("rcWhy_take", t(REASON[c.reason ?? "repeat"]));

function Row({ v, c, clip }: { v: View; c: Cut; clip: Clip }) {
  const held = holder(v, c), name = t("rcCut", c.cut, t(KIND[c.kind]));
  const play = (cls: "rcnow" | "rcafter", label: "rcPlayNow" | "rcPlayCut", ranges: () => [number, number][]) => {
    const key = cls + c.cut, on = v.playing === key;
    return <Button size="sm" variant="ghost" className={cls} icon={ico(on ? Square : Play)} label={t(on ? "rcStop" : label)} onClick={() => hear(clip, key, ranges())} />;
  };
  return (
    <li className="rccut" data-kind={c.kind} data-doubt={doubtful(c) || undefined}>
      <CheckboxInput label={name} value={v.picked.has(c.cut) || held !== undefined} isDisabled={held !== undefined || !!v.applying}
        onChange={(on) => { if (on) v.picked.add(c.cut); else v.picked.delete(c.cut); changed(); }} />
      <button type="button" className="rcwhat" onClick={() => seek(c.start)}>
        <span className="mut">{span(c)}</span>{c.text && <span> “{c.text}”</span>}
      </button>
      <div className="mut">{why(c)}{held !== undefined && " · " + t("rcWithin", held)}</div>
      {doubtful(c) && <div className="rcdoubt">{t("rcDoubt")}: {t(c.approximate ? "txApprox" : "rcUnsure")}</div>}
      <div className="row wrap">
        {play("rcnow", "rcPlayNow", () => sources(clip, c.start - AROUND, c.end + AROUND))}
        {play("rcafter", "rcPlayCut", () => [...sources(clip, c.start - AROUND, c.start), ...sources(clip, c.end, c.end + AROUND)])}
      </div>
    </li>
  );
}

export function RoughCut({ v, clip }: { v: View; clip: Clip }) {
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => { head.current?.focus(); }, []);
  const d = v.data, going = d ? goes(v) : [], stale = !!d && (!!v.stale || d.revision !== S().revision);
  return (
    <section id="rough" aria-labelledby="rchead">
      <h3 id="rchead" ref={head} tabIndex={-1}>{t("rcTitle")}</h3>
      {!d ? <div className="mut" role="status">{t("rcBusy")}</div> : d.cuts.length ? <div className="mut">{t("rcHint")}</div> : <div id="rcnone">{t("rcNone")}</div>}
      {d && KINDS.map((k) => {
        const of = d.cuts.filter((c) => c.kind === k), n = of.filter((c) => going.includes(c)).length;
        return !!of.length && (
          <div key={k} className="rckind" data-kind={k}>
            <CheckboxInput label={t("rcKindCount", t(KIND[k]), n, of.length)} value={n === of.length ? true : n ? "indeterminate" : false} isDisabled={!!v.applying}
              onChange={(on) => { for (const c of of) if (on) v.picked.add(c.cut); else v.picked.delete(c.cut); changed(); }} />
          </div>
        );
      })}
      {!!d?.cuts.length && <>
        <ol>{d.cuts.map((c) => <Row key={c.cut} v={v} c={c} clip={clip} />)}</ol>
        <div className="mut">{t("rcHear")}</div>
      </>}
      {!!d?.not_proposed.length && (
        <details id="rcnot">
          <summary>{t("rcNot", d.not_proposed.length)}</summary>
          <ul>{d.not_proposed.map((x, i) => <li key={i} className="mut">{span(x)} {t(KIND[x.kind])}{x.text && " “" + x.text + "”"}: {t(NOT[x.code])}</li>)}</ul>
        </details>
      )}
      <div className="rcbar">
        {stale && (
          <div id="rcstale" role="alert">
            <Banner status="warning" title={t("rcStale")} collapsible={false} />
            <Button id="rcagain" size="sm" label={t("rcAgain")} onClick={() => suggestCuts(v.clip)} />
          </div>
        )}
        {!!d?.cuts.length && <div id="rctotal" role="status">{t("rcSaves", going.length, saved(going).toFixed(1))}</div>}
        <div className="row wrap">
          <Button id="rcclose" size="sm" label={t("rcClose")} isDisabled={!!v.applying} onClick={close} />
          {!!d?.cuts.length && <Button id="rcapply" size="sm" variant="primary" icon={ico(Scissors)} label={t("rcApply", going.length)} isLoading={!!v.applying} isDisabled={!going.length || stale} onClick={() => apply(v)} />}
        </div>
      </div>
    </section>
  );
}
