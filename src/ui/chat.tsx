import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { IconButton } from "@astryxdesign/core/IconButton";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Selector } from "@astryxdesign/core/Selector";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Bot, Check, Crosshair, MessageSquarePlus, Send, Shield, Square, X } from "lucide-react";
import { Changes } from "./activity.tsx";
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail, show } from "./messages.ts";
import { answered, onChatMode, onProposal } from "./chat-events.ts";
import { changed, findClip, select, st, statusChanged, total } from "./state.ts";
import { takeOf, watch } from "./audition.ts";
import { stopPlay } from "./jobs.ts";
import type { ApiError, Dict } from "./types.ts";

/** read the chat's mode and waiting edit again (after a send was refused for a stale mode) */
const resyncChat = () => fetch("/api/chat", { cache: "no-store" }).then((r) => r.json()).then((j) => { onProposal({ seq: j.proposal_seq, proposal: j.proposal }); onChatMode(j); }, () => { /* away: the stream's reconnect sends both */ });

/** a picture of one side at time at: none past that side's end (it has no frame there), said so instead of a stand-in frame */
function Pic({ src, label, end, at }: { src: string; label: string; end: number; at: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const off = !(at < end);
  return (
    <figure data-off={off || undefined}>
      {off || failed ? <div className="calt-none mut" role="img" aria-label={label + ": " + (off ? t("altPast", fixed(end)) : t("altNoPic"))}>{off ? t("altPast", fixed(end)) : t("altNoPic")}</div>
        : <img src={src} alt={label} onError={() => setFailed(true)} />}
      <figcaption className="mut">{label}</figcaption>
    </figure>
  );
}

/** one batch of the waiting edit: its validation, length, change and ops; with several, its picture beside the project's at the time all are compared at */
function Alt({ v, a, k, many, at }: { v: Dict; a: Dict; k: number; many: boolean; at: number }) {
  const pic = (alt: number) => "/api/chat/preview?id=" + encodeURIComponent(v.id) + "&alt=" + alt + "&t=" + at;
  return (
    <div className="calt" data-alt={k}>
      {many && <h4>{t("altTitle", k + 1, a.label)}</h4>}
      {many && <div className="calt-pics">
        <Pic src={pic(-1)} label={t("altBefore", fixed(at))} end={a.before.duration} at={at} />
        <Pic src={pic(k)} label={t("altAfter", k + 1, fixed(at))} end={a.after.duration} at={at} />
      </div>}
      <div className="mut">{t("propValid", a.errors, a.warnings)}{" · "}{t("propDuration", a.before.duration, a.after.duration)}</div>
      {a.speech_estimated && <div className="mut cprop-speech" id={many ? undefined : "cprop-speech"}>{t("propSpeech")}</div>}
      {a.issues?.length > 0 && <ul className="cissues">{a.issues.map((i: Dict, n: number) => <li key={n} className={i.level === "error" ? "cerr" : "mut"}>{i.message}</li>)}</ul>}
      <Changes d={a as { changes: never[]; more: number }} />
      <details><summary>{t("propOps")}</summary><pre className="mono">{JSON.stringify(a.ops, null, 1)}</pre></details>
    </div>
  );
}
const fixed = (x: number) => (+x).toFixed(2);

/** the whole versions of the waiting edit, to watch and hear: the project as it is and each option, all of it or a stretch (from and to, in seconds, of the version's own time) */
function Watch({ v, alts }: { v: Dict; alts: Dict[] }) {
  const [shown, setShown] = useState<number | null>(null), [from, setFrom] = useState(""), [to, setTo] = useState("");
  useEffect(() => { setShown(null); setFrom(""); setTo(""); }, [v.id]);
  const a = from === "" ? NaN : Number(from), b = to === "" ? NaN : Number(to), stretch = Number.isFinite(a) || Number.isFinite(b);
  const bad = (from !== "" && !(a >= 0)) || (to !== "" && !(b > 0)) || (Number.isFinite(a) && Number.isFinite(b) && b <= a);
  const go = (k: number) => { setShown(k); watch(v.id, k, stretch ? { start: Number.isFinite(a) ? a : 0, end: Number.isFinite(b) ? b : 1e9 } : undefined); };
  const ks = [-1, ...alts.map((_, k) => k)];
  const label = (k: number) => k < 0 ? t("watchNow") : t("watchOption", k + 1);
  const x = shown === null ? undefined : takeOf(v.id, shown);
  return (
    <section id="cwatch" aria-labelledby="cwatch-h">
      <h4 id="cwatch-h">{t("watchHead")}</h4>
      <div className="row calt-at">
        <label className="nfield">{t("watchFrom")}<input id="cwatch-a" type="number" min={0} step="any" value={from} placeholder="0" onChange={(e) => setFrom(e.currentTarget.value)} /></label>
        <label className="nfield">{t("watchTo")}<input id="cwatch-b" type="number" min={0} step="any" value={to} placeholder={t("watchWhole")} onChange={(e) => setTo(e.currentTarget.value)} /></label>
      </div>
      <div className="row cwatch-go">
        {ks.map((k) => {
          const tk = takeOf(v.id, k), busy = !!tk && !tk.url && !tk.error;
          return <Button key={k} size="sm" variant={shown === k ? "secondary" : "ghost"} className="cwatch-b" data-alt={k} label={busy ? t("watchDrawing", tk!.pct) : tk?.url ? t("watchAgain") + ": " + label(k) : label(k)} aria-pressed={shown === k} isDisabled={st.chat.answering || bad || busy} onClick={() => go(k)} />;
        })}
      </div>
      {x?.url && <video id="cwatch-video" key={x.url} src={x.url} controls preload="auto" aria-label={t("watchVideo", shown! < 0 ? t("watchNow") : t("watchOption", shown! + 1))} />}
      {x?.error && <div className={x.error.code === "cancelled" ? "mut" : "cerr"} role="status">{x.error.code === "cancelled" ? t("watchCancelled") : t("watchFailed", x.error.message ?? "")}</div>}
      {ks.map((k) => {
        const r = takeOf(v.id, k)?.result;
        return r ? <div key={k} className="mut cwatch-info" data-alt={k}>{label(k) + ": " + t("watchInfo", fixed(r.duration), r.has_audio ? t("watchSound") : t("watchSilent"), r.loudness?.integrated_lufs == null ? t("watchNoLufs") : r.loudness.integrated_lufs + " LUFS",
          r.qa?.ok ? t("watchQaOk") : t("watchQaIssues", r.qa?.issues?.length ?? 0, (r.qa?.issues ?? []).map((i: Dict) => i.type).join(", ")))}</div> : null;
      })}
    </section>
  );
}

/** the times worth comparing at: where each alternative's changes start (an edit inside a clip, such as a keyframe, may show later: the time field takes any) */
const momentsOf = (alts: Dict[]) => [...new Set(alts.flatMap((a) => (a.changes as Dict[]).filter((c) => typeof c.t === "number").map((c) => +(+c.t).toFixed(2))))].sort((x, y) => x - y).slice(0, 8);

function Proposal({ v }: { v: Dict }) {
  const answering = st.chat.answering, alts: Dict[] = v.alternatives, many = alts.length > 1, moments = momentsOf(alts);
  const [pick, setPick] = useState<number | null>(null);
  const first = () => +Math.min(...alts.map((a) => +a.at)).toFixed(2), [at, setAt] = useState<number>(first);
  useEffect(() => { setPick(null); setAt(first()); }, [v.id]);
  // the answer settles this edit when the server confirms it, whether or not the stream is there to say so; a newer edit shown meanwhile stays. An answer
  // with no reply (offline) or a refused one (it was answered or expired elsewhere) reads the chat again: the panel shows what waits, if anything
  const go = (approve: boolean) => {
    st.chat.answering = true; changed();
    api(approve ? "/api/chat/approve" : "/api/chat/reject", { id: v.id, ...(approve && many ? { alt: pick } : {}) }).then((r) => {
      answered(v.id);
      show("ok", r.rejected ? t("revRejected") : r.chosen ? t("revChosen", r.chosen.alternative + 1, r.chosen.label, r.revision) : t("revApproved", r.revision));
    }, (e: ApiError) => {
      if (st.chat.proposal?.id === v.id) { st.chat.answering = false; changed(); }
      fail(e.code === "offline" ? { ...e, message: t("answerUnconfirmed", e.message ?? "") } : e);
      resyncChat();
    });
  };
  const ops = alts.reduce((n, a) => n + a.ops.length, 0);
  return (
    <section id="cprop" aria-labelledby="cprop-title" data-id={v.id}>
      <div className="cpropbody">
      <h3 id="cprop-title">{many ? t("propAlts", v.author, alts.length, v.revision) : t("propTitle", v.author, ops, v.revision)}</h3>
      {v.scope && <div className="mut cscope">{t("scopeShown", scopeLabel(v.scope))}</div>}
      {v.only && <div className="mut conly">{v.only.length ? t("onlyShown", v.only.join(", ")) : t("onlyNew")}</div>}
      {many ? (
        <div role="radiogroup" aria-labelledby="cprop-title" className="calts">
          {alts.map((a, k) => (
            <label key={k} className={"caltpick" + (pick === k ? " on" : "")}>
              <input type="radio" name={"calt-" + v.id} value={k} checked={pick === k} disabled={answering} onChange={() => setPick(k)} />
              <Alt v={v} a={a} k={k} many at={at} />
            </label>
          ))}
        </div>
      ) : <Alt v={v} a={alts[0]} k={0} many={false} at={at} />}
      <Watch v={v} alts={alts} />
      {many && <div className="row calt-at">
        <label className="nfield">{t("altAt")}<input id="calt-t" type="number" min={0} step="any" value={at} onChange={(e) => { const x = e.currentTarget.valueAsNumber; if (Number.isFinite(x) && x >= 0) setAt(x); }} /></label>
        {moments.map((m) => <Button key={m} size="sm" variant={m === at ? "secondary" : "ghost"} className="calt-m" label={fixed(m) + " s"} aria-pressed={m === at} onClick={() => setAt(m)} />)}
      </div>}
      </div>
      <div className="row cpropgo">
        <Button id="capprove" size="sm" variant="primary" icon={ico(Check)} label={many ? (pick === null ? t("altChoose") : t("altApply", pick + 1)) : t("propApprove")} isDisabled={answering || (many && pick === null)} onClick={() => go(true)} />
        <Button id="creject" size="sm" variant="secondary" icon={ico(X)} label={many ? t("altRejectAll") : t("propReject")} isDisabled={answering} onClick={() => go(false)} />
      </div>
    </section>
  );
}

/** the limits the person set that no longer hold: the range ticked with its marks gone (the timeline got shorter), a protected clip or track that is gone.
 *  The next message is refused until they are set again or removed: a limit is never dropped without the person seeing it. */
function lostLimits(): string[] {
  const L = st.chat.limits, { a, b } = st.range, tracks = st.S?.timeline.tracks ?? [];
  return [...(L.range && a === null && b === null ? [t("limitRangeLost")] : []), ...L.clips.filter((id) => !findClip(id)).map((id) => t("limitClipLost", id)),
    ...L.tracks.filter((id) => !tracks.some((tr) => tr.id === id)).map((id) => t("limitTrackLost", id))];
}

/** the limits as sent: the range the in/out marks give, the protected clips and tracks; none set: undefined */
function scopeOf(): Dict | undefined {
  const L = st.chat.limits, { a, b } = st.range, s: Dict = {};
  if (L.range && (a !== null || b !== null)) s.range = [a ?? 0, b ?? total()];
  if (L.clips.length) s.clips = L.clips;
  if (L.tracks.length) s.tracks = L.tracks;
  return Object.keys(s).length ? s : undefined;
}
const selectedIds = () => [...new Set([...st.picked, ...(st.sel ? [st.sel] : [])])];
/** what goes along with the next message as context: the selected clips and the in/out marks; neither: undefined */
function selectionOf(): Dict | undefined {
  const { a, b } = st.range, clips = selectedIds().filter((id) => findClip(id)), s: Dict = {};
  if (clips.length) s.clips = clips;
  if (a !== null || b !== null) s.range = [a ?? 0, b ?? total()];
  return Object.keys(s).length ? s : undefined;
}
const fix = (x: number) => +x.toFixed(2);
const selectionLabel = (s: Dict) => [s.clips ? t("selClips", s.clips.join(", ")) : "", s.range ? t("scopeRange", fix(s.range[0]), fix(s.range[1])) : ""].filter(Boolean).join(" · ");
const scopeLabel = (s: Dict) => [s.range ? t("scopeRange", fix(s.range[0]), fix(s.range[1])) : "", s.clips ? t("scopeClips", s.clips.join(", ")) : "", s.tracks ? t("scopeTracks", s.tracks.join(", ")) : ""].filter(Boolean).join(" · ");

/** what the next messages may change: the in/out range, protected clips and tracks (the server refuses every other edit of the run) */
function Limits() {
  const L = st.chat.limits, { a, b } = st.range, hasRange = a !== null || b !== null, busy = st.chat.busy, lost = lostLimits();
  const picked = selectedIds().filter((id) => !L.clips.includes(id));
  return (
    <details id="climits" open={!!scopeOf() || lost.length > 0}>
      <summary>{t("limits")}{scopeOf() ? " · " + scopeLabel(scopeOf()!) : ""}</summary>
      <div className="mut">{t("limitsHint")}</div>
      {lost.length > 0 && <div id="climits-lost" className="cerr" role="alert">{t("limitsLost", lost.join("; "))}</div>}
      <CheckboxInput id="crange" label={hasRange ? t("limitRange", fix(a ?? 0), fix(b ?? total())) : L.range ? t("limitRangeLost") : t("limitNoRange")} value={L.range} isDisabled={busy || (!hasRange && !L.range)}
        onChange={(on: boolean) => { L.range = on; changed(); }} />
      <div className="row cprot">
        <Button id="cprotect" size="sm" variant="secondary" icon={ico(Shield)} label={t("protectSel")} isDisabled={busy || !picked.length} onClick={() => { L.clips = [...L.clips, ...picked]; changed(); }} />
        {L.clips.map((id) => <Button key={id} size="sm" variant="ghost" className="cchip" data-id={id} label={id} aria-label={t("unprotect", id)} icon={ico(X)} isDisabled={busy}
          onClick={() => { L.clips = L.clips.filter((x) => x !== id); changed(); }} />)}
      </div>
      <fieldset id="ctracks"><legend className="mut">{t("protectTracks")}</legend>
        {[...new Set([...(st.S?.timeline.tracks ?? []).map((tr) => tr.id), ...L.tracks])].map((id) => <CheckboxInput key={id} id={"ctrack-" + id} label={id} value={L.tracks.includes(id)} isDisabled={busy}
          onChange={(on: boolean) => { L.tracks = on ? [...L.tracks, id] : L.tracks.filter((x) => x !== id); changed(); }} />)}
      </fieldset>
    </details>
  );
}

/** the frame the next message points at: Point picks a box on the viewer's picture (viewer.tsx Pointer); it is sent only with the sharing box ticked */
function Pointed() {
  const p = st.chat.point, busy = st.chat.busy;
  if (!p) return <Button id="cpoint" size="sm" variant="secondary" icon={ico(Crosshair)} label={st.chat.pointing ? t("pointHint") : t("pointFrame")} isDisabled={busy || st.chat.pointing || !(total() > 0)}
    onClick={() => { stopPlay(); st.chat.pointing = true; changed(); }} />;
  return (
    <div id="cpointed">
      <div className="row"><span className="mono">{t("pointed", fix(p.t), p.revision)}</span><span className="grow" />
        <IconButton id="cunpoint" size="sm" variant="ghost" label={t("pointClear")} tooltip={t("pointClear")} icon={ico(X)} onClick={() => { st.chat.point = null; st.chat.consent = false; changed(); }} /></div>
      <CheckboxInput id="cconsent" label={t("pointConsent")} value={st.chat.consent} isDisabled={busy} onChange={(on: boolean) => { st.chat.consent = on; changed(); }} />
    </div>
  );
}

const modelName = (m: Dict) => (m.provider ? m.provider + "/" : "") + m.model + (m.resolved ? " (" + m.resolved + ")" : "");

/** the model that answers this conversation, and the warning when it is not the one expected: kept by the server, so a reload and every page show it */
function Model() {
  const v = st.chat.model;
  if (!v) return null;
  const w = v.warning; // it names the model itself: the line is not said twice
  if (!w) return <div id="cmodel" className="mut">{t("modelNow", modelName(v.last))}</div>;
  return <div id="cmodelwarn" role="alert" data-why={w.why}>{(w.why === "default" ? t("modelNotDefault", w.answered, w.usual) : t("modelChanged", w.usual, w.answered)) + " " + t("modelAdvice")}</div>;
}

function Entry({ e }: { e: Dict }) {
  if (e.kind === "model") return <div className="cmodel mut">{modelName(e)}</div>;
  if (e.kind === "user") return (
    <div className="cuser">{e.text}
      {e.frame && <a className="cframe" href={e.frame.url} target="_blank" rel="noreferrer"><img src={e.frame.url} alt={t("frameAlt")} /></a>}
      {e.selection && <div className="csel">{t("selShown", selectionLabel(e.selection))}</div>}
      {e.scope && <div className="cscope">{t("scopeShown", scopeLabel(e.scope))}</div>}
    </div>
  );
  if (e.kind === "text") return <div className="cbot">{e.text}</div>;
  if (e.kind === "tool") return <div className="ctool">{"→ " + e.name + " " + JSON.stringify(e.input).slice(0, 200)}</div>;
  if (e.kind === "tool_result") return <div className={"ctool" + (e.ok ? "" : " cerr")}>{(e.ok ? "← " : "✗ ") + e.text.slice(0, 200)}</div>;
  if (e.kind === "review") return <div className={"creview " + e.status}>{e.status === "approved" ? (e.label ? t("revChosen", e.alternative + 1, e.label, e.revision) : t("revApproved", e.revision)) : e.status === "rejected" ? t("revRejected") : t("revExpired", e.reason)}</div>;
  return <div className={"mut" + (e.error ? " cerr" : "")}>{e.stopped ? t("chatStopped") : e.error ? e.error : t("chatDone")}</div>;
}

export function Chat() {
  const [msg, setMsg] = useState("");
  useEffect(() => { fetch("/api/chat").then((r) => r.json()).then((j) => { st.chat.engine = j; st.chat.cli = j.cli ?? j.clis[0] ?? null; onProposal({ seq: j.proposal_seq, proposal: j.proposal }); onChatMode(j); statusChanged(); }); }, []);
  const eng = st.chat.engine;
  const newChat = () => api("/api/chat/reset").then(() => { st.chat.log = []; changed(); }, (e: ApiError) => fail(e));
  if (!eng) return <div id="chat" className="pbody" />; // no form before the CLI to send is known
  if (!eng.available) return <div id="chat" className="pbody"><EmptyState isCompact icon={ico(Bot)} title={t("chat")} description={t("chatMissing", eng.hint)} /></div>;
  const send = (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const message = msg.trim(), p = st.chat.point, scope = scopeOf(), selection = selectionOf();
    if (!message) return;
    if (p && !st.chat.consent) { fail({ message: t("pointNeedsConsent") }); return; }
    const lost = lostLimits();
    if (lost.length) { fail({ message: t("limitsLost", lost.join("; ")) }); return; }
    // the mode shown goes with the message: the server refuses it (conflict) when another page changed the mode, and the panel then shows the mode as it is.
    // A frame of a revision that is no longer the project's is a conflict too: the person pointed at a picture that changed, so it is dropped
    api("/api/chat", { message, cli: st.chat.cli, review: st.chat.review, ...(scope ? { scope } : {}), ...(selection ? { selection } : {}), ...(p ? { frame: { ...p, consent: true } } : {}) })
      .then(() => { setMsg(""); st.chat.point = null; st.chat.consent = false; changed(); }, (e: ApiError) => {
        fail(e);
        if (e.code === "conflict") { if (p && p.revision !== st.S?.revision) { st.chat.point = null; st.chat.consent = false; changed(); } resyncChat(); }
      });
  };
  const selection = selectionOf();
  return (
    <div id="chat" className="pbody">
      {eng.clis.length > 1 && (
        <Selector id="ccli" size="sm" label={t("chatCli")} value={st.chat.cli ?? ""} isDisabled={st.chat.busy} options={eng.clis} onChange={(v) => { st.chat.cli = v; newChat(); }} />
      )}
      <div id="cbody">
        <Model />
        <div id="clog">
          {!st.chat.log.length && <EmptyState isCompact icon={ico(Bot)} title={t("chat")} description={t("chatHint")} />}
          {st.chat.log.map((e, i) => <Entry key={i} e={e} />)}
        </div>
        {st.chat.proposal && <Proposal v={st.chat.proposal} />}
        <Limits />
        <CheckboxInput id="creview" label={t("reviewMode")} description={t("reviewModeHint")} value={st.chat.review} isDisabled={st.chat.busy}
          onChange={(on: boolean) => api("/api/chat/review", { on }).then(onChatMode, (e: ApiError) => fail(e))} />
      </div>
      <form id="cform2" onSubmit={send}>
        <TextArea htmlName="msg" label={t("chat")} isLabelHidden rows={3} placeholder={t("chatPlaceholder")} value={msg} onChange={setMsg}
          onKeyDown={(e: React.KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form!.requestSubmit(); } }} />
        {selection && <div className="row"><div id="csel" className="mut grow">{t("selSending", selectionLabel(selection))}</div>
          {selection.clips && <IconButton id="cselclear" size="sm" variant="ghost" label={t("selClear")} tooltip={t("selClear")} icon={ico(X)} onClick={() => { st.picked = []; select(null); }} />}</div>}
        <Pointed />
        <div className="row">
          <Button id="csend" type="submit" size="sm" variant="primary" icon={ico(Send)} label={t("chatSend")} isDisabled={st.chat.busy || (!!st.chat.point && !st.chat.consent) || lostLimits().length > 0} />
          <IconButton id="cstop" size="sm" label={t("chatStop")} tooltip={t("chatStop")} icon={ico(Square)} isDisabled={!st.chat.busy} onClick={() => api("/api/chat/stop").catch((e: ApiError) => fail(e))} />
          <span className="grow" />
          <IconButton id="cnew" size="sm" variant="ghost" label={t("chatNew")} tooltip={t("chatNew")} icon={ico(MessageSquarePlus)} isDisabled={st.chat.busy} onClick={newChat} />
        </div>
      </form>
    </div>
  );
}
