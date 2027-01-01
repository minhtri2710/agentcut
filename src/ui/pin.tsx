// Pinning a clip to a flat surface (pin.ts): the inspector's panel (pin and unpin, follow a video) and the four corner handles on the viewer's picture.
// A corner change is written once, when the pointer or the arrow key is let go, at the revision it started from; a shape no picture can be seen as is
// explained and the handles go back. On a clip whose corners are keyed, the change is the key at the playhead.
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { Pin as PinIcon, PinOff, Route, X } from "lucide-react";
import { useRef } from "react";
import { cornerKeys, isPinned, motionIssue, PLACEMENT, type Quad, quadAt, shapeFault } from "../pin.ts";
import { api, ops } from "./api.ts";
import { drawnBox } from "./frame.ts";
import { type Key, t } from "./i18n.ts";
import { cancelTask, onJobOf, settle } from "./jobs.ts";
import { near } from "./keyframes.ts";
import { ico } from "./kit.tsx";
import { fail, show } from "./messages.ts";
import { $, changed, findClip, S, st, useChannel, V } from "./state.ts";
import { reloadState } from "./sync.ts";
import { dur, start } from "./time.ts";
import type { Clip, Dict, Job, Op } from "./types.ts";

const canvas = () => [S().timeline.settings.width, S().timeline.settings.height] as const;
/** the playhead as a time from the clip's start, and whether the clip is on screen then */
function clipTime(c: Clip) {
  const v = V(), lt = +((st.t - v.off) / v.k - start(c)).toFixed(3);
  return { lt, on: lt >= 0 && lt < dur(c) - 1e-6 };
}
function keysOf(c: Clip) {
  const [W, H] = canvas(), keys = cornerKeys((c.keyframes as Dict | undefined)?.corners ?? [[0, c.corners]], W, H);
  return typeof keys === "string" ? null : keys;
}
const keyed = (c: Clip) => !!(c.keyframes as Dict | undefined)?.corners;
const shapeAt = (c: Clip, lt: number): Quad | null => { const keys = isPinned(c) ? keysOf(c) : null; return keys && quadAt(keys, lt); };
const round = (q: Quad) => q.map((p) => p.map((v) => Math.round(v * 100) / 100)) as Quad;

// ------------------------------------------------------------ a corner change
/** the shape being dragged or keyed, until the page's state holds it. revision: what it started from; saved: the revision that has it */
type Draft = { id: string; lt: number; quad: Quad; revision: number; saved?: number };
let draft: Draft | null = null, saving = false;

const live = (c: Clip, lt: number) => (draft && draft.id === c.id && (draft.saved === undefined || S().revision < draft.saved) ? draft : null) ?? { id: c.id, lt, quad: shapeAt(c, lt)!, revision: S().revision };

/** move corner i of the shape by (dx, dy) project px from `from` */
function moveCorner(from: Draft, i: number, dx: number, dy: number) {
  const quad = round(from.quad.map((p, j) => (j === i ? [p[0] + dx, p[1] + dy] : p)) as Quad);
  if (draft && draft.id === from.id && draft.saved === undefined) draft.quad = quad;
  else draft = { id: from.id, lt: from.lt, quad, revision: from.saved ?? from.revision };
  changed();
}

const drop = () => { draft = null; changed(); };
const refuse = (fault: string) => { show("err", t(("pinBad_" + fault) as Key)); drop(); };

function commit(): void {
  const d = draft;
  if (!d || saving || d.saved !== undefined) return;
  if (S().revision < d.revision) { reloadState().then(commit, fail); return; } // the keys to change are those of the revision just saved
  const c = findClip(d.id);
  if (!c || JSON.stringify(shapeAt(c, d.lt) && round(shapeAt(c, d.lt)!)) === JSON.stringify(d.quad)) { drop(); return; }
  const fault = shapeFault(d.quad);
  if (fault) { refuse(fault); return; }
  let op: Op = { op: "update_clip", id: c.id, set: { corners: d.quad } };
  if (keyed(c)) {
    const keys = keysOf(c)!, had = keys.find((k) => near(k[0], d.lt));
    const next = keys.filter((k) => k !== had).concat([[had ? had[0] : d.lt, d.quad, had?.[2]]]).sort((a, b) => a[0] - b[0]);
    if (motionIssue(next)) { refuse("motion"); return; }
    op = { op: "set_keyframes", id: c.id, prop: "corners", keyframes: next.map(([at, q, e]) => (e ? [at, q, e] : [at, q])) };
  }
  saving = true;
  const sent = d.quad;
  ops([op], "corners " + c.id, d.revision).then((r) => {
    saving = false;
    if (!r) drop();
    else if (draft === d && d.quad !== sent) { d.revision = r.revision as number; commit(); } // the arrows went on while it was saving
    else if (draft === d) { d.saved = r.revision as number; changed(); }
  });
}

const CORNERS: Key[] = ["pinTL", "pinTR", "pinBR", "pinBL"];
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** the four corner handles over the viewer's picture; one off the stage is held at its edge, so every corner can be taken hold of */
export function PinHandles() {
  useChannel("t"); useChannel("frame");
  const drag = useRef<{ i: number; x: number; y: number; from: Draft } | null>(null);
  const c = st.S && st.sel ? findClip(st.sel) : null;
  if (!c || !isPinned(c) || V().nested || st.playing || st.play || st.chat.pointing) return null;
  const { lt, on } = clipTime(c);
  if (!on || !shapeAt(c, lt)) return null;
  const [W, H] = canvas(), stage = $("stage").getBoundingClientRect(), pic = drawnBox($("frame"), W, H), k = pic.width / W;
  const quad = live(c, lt).quad, at = quad.map(([x, y]) => [pic.left - stage.left + x * k, pic.top - stage.top + y * k]);
  const held = (v: number, max: number) => Math.min(max - 14, Math.max(14, v));
  return (
    <div id="pinlayer">
      <svg aria-hidden="true"><polygon points={at.map((p) => p.join(",")).join(" ")} /></svg>
      {at.map(([x, y], i) => (
        <button key={i} type="button" className="pinh" data-corner={i} data-off={held(x, stage.width) !== x || held(y, stage.height) !== y}
          style={{ left: held(x, stage.width) + "px", top: held(y, stage.height) + "px" }} aria-describedby="pinkeys"
          aria-label={t("pinCorner", t(CORNERS[i]), Math.round(quad[i][0]), Math.round(quad[i][1]))}
          onPointerDown={(e) => { if (e.button) return; e.preventDefault(); e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId); drag.current = { i, x: e.clientX, y: e.clientY, from: { ...live(c, lt) } }; }}
          onPointerMove={(e) => { const g = drag.current; if (g) moveCorner(g.from, g.i, (e.clientX - g.x) / k, (e.clientY - g.y) / k); }}
          onPointerUp={() => { if (drag.current) { drag.current = null; commit(); } }}
          onPointerCancel={() => { drag.current = null; drop(); }}
          onKeyDown={(e) => {
            const d = ARROWS[e.key];
            if (!d || e.altKey || e.metaKey || e.ctrlKey) return;
            e.preventDefault(); e.stopPropagation(); // the page's own arrow keys step the playhead: here they move the corner
            const by = e.shiftKey ? 10 : 1;
            moveCorner(live(c, lt), i, d[0] * by, d[1] * by);
          }}
          onKeyUp={(e) => { if (ARROWS[e.key]) commit(); }}
          onBlur={() => { if (!drag.current) commit(); }} />
      ))}
      <span id="pinkeys" className="visually-hidden">{t("pinKeys")}</span>
    </div>
  );
}

// ------------------------------------------------------------ pin, unpin, follow
/** turn pinning on where the clip is now: the corners are its shape on the frame, and the fields they replace go in the same undo step */
async function pinOn(c: Clip) {
  const { lt } = clipTime(c), kf = (c.keyframes ?? {}) as Dict;
  let at: Dict;
  try { at = await api("/api/pin/start", { id: c.id, tl: lt }); } catch (e) { return fail(e as never); }
  const fields = Object.entries(PLACEMENT).filter(([k, same]) => c[k] != null && c[k] !== same).map(([k]) => k), keys = Object.keys(PLACEMENT).filter((k) => kf[k] != null);
  const set: Dict = { corners: at.corners, ...(at.size ? { size: at.size } : {}), ...Object.fromEntries(fields.map((k) => [k, null])) };
  const r = await ops([...keys.map((prop) => ({ op: "set_keyframes", id: c.id, prop, keyframes: null })), { op: "update_clip", id: c.id, set }], "pin " + c.id, at.revision as number);
  const gone = [...fields, ...keys.map((k) => "keyframes." + k)];
  if (r && gone.length) show("ok", t("pinReplaced", gone.join(", ")));
}

function unpin(c: Clip) {
  const set: Dict = { ...(c.corners != null ? { corners: null } : {}), ...((c.pending as Dict | undefined)?.pin_to ? { pending: null } : {}) };
  ops([...(keyed(c) ? [{ op: "set_keyframes", id: c.id, prop: "corners", keyframes: null }] : []), ...(Object.keys(set).length ? [{ op: "update_clip", id: c.id, set }] : [])], "unpin " + c.id);
}

type Ask = { id: string; target: string; corners: Quad; at: number; revision: number };
let following: { job: string; id: string; pct: number } | null = null, starting = false;
const chosen: Record<string, string> = {};
/** what the last follow of a clip found; shape: the corners it left, as long as they are still those */
const found: Record<string, { result: Dict; shape?: string }> = {};
const shapeText = (c: Clip) => JSON.stringify([c.corners, (c.keyframes as Dict | undefined)?.corners]);

function follow(ask: Ask, allow?: string[]) {
  if (following || starting) return;
  starting = true; delete found[ask.id]; changed();
  api("/api/follow", { ...ask, ...(allow ? { allow_download: allow } : {}) }).then((j) => {
    following = { job: j.id as string, id: ask.id, pct: 0 }; starting = false;
    asked[j.id as string] = ask;
    settle(j as unknown as Job); changed();
  }, (e) => { starting = false; changed(); fail(e); });
}
const asked: Record<string, Ask> = {};

onJobOf((j) => {
  const ask = asked[j.id];
  if (!ask) return false;
  if (j.status === "running") { if (following) following.pct = Math.round(j.progress * 100); changed(); return true; }
  delete asked[j.id]; following = null;
  if (j.status === "cancelled") show("ok", t("taskCancelled", t("taskFollow")));
  else if (j.status === "failed") {
    // the OpenCV download starts only after the dialog's yes
    if (j.error!.code === "model_not_cached" && j.error!.models) st.consent = { ...j.error!, retry: (names) => follow(ask, names) };
    else fail(j.error!);
  } else {
    found[ask.id] = { result: j.result! };
    show("ok", t((j.result!.followed as Dict[]).length ? "pinDone" : "pinNothing"));
  }
  changed();
  return true;
});

const span = (x: Dict) => (x.start as number).toFixed(2) + "–" + (x.end as number).toFixed(2) + " s";

function Found({ c }: { c: Clip }) {
  const f = found[c.id];
  if (!f || S().revision < (f.result.revision as number)) return null;
  f.shape ??= shapeText(c);
  if (f.shape !== shapeText(c)) return null;
  const yes = f.result.followed as Dict[], no = f.result.not_followed as Dict[], removed = (f.result.removed ?? []) as string[];
  return (
    <div id="pinresult" className="col" role="status">
      {yes.length ? <div>{t("pinFollowedAt", yes.map(span).join(", "))}</div> : <div>{t("pinNothing")}</div>}
      {no.map((x, i) => <div key={i} className="mut">{t("pinLostAt", span(x), t(("pinWhy_" + x.why) as Key))}</div>)}
      {!!removed.length && <div className="mut">{t("pinReplaced", removed.join(", "))}</div>}
    </div>
  );
}

/** the videos a clip can follow: those on screen some of the time it is */
const targets = (c: Clip) => V().tracks.flatMap((tr) => tr.hidden ? [] : tr.clips).filter((x) => x.type === "video" && x.id !== c.id && start(x) < start(c) + dur(c) && start(x) + dur(x) > start(c));

function Follow({ c, ro, lt, on }: { c: Clip; ro: boolean; lt: number; on: boolean }) {
  const list = targets(c), now = (x: Clip) => { const u = start(c) + lt; return u >= start(x) && u < start(x) + dur(x); };
  const target = list.find((x) => x.id === chosen[c.id]) ?? list.find(now) ?? list[0], quad = on ? shapeAt(c, lt) : null;
  const name = (x: Clip) => { const path = st.S!.timeline.assets[x.asset as string]?.path ?? ""; return x.id + " · " + path.split(/[\\/]/).pop(); };
  if (!target) return <div className="mut">{t("pinNoVideo")}</div>;
  if (following?.id === c.id) return (
    <div id="pinbusy" className="row wrap">
      <span role="status">{t("pinFollowing", following.pct)}</span>
      <progress max={100} value={following.pct} aria-label={t("taskFollow")} />
      <Button id="pincancel" size="sm" icon={ico(X)} label={t("cancel")} onClick={() => cancelTask(following!.job)} />
    </div>
  );
  return (
    <>
      <div className="prop"><label>{t("pinTarget")}</label>
        <div className="pval one"><Selector id="pintarget" label={t("pinTarget")} isLabelHidden size="sm" isDisabled={ro} value={target.id} options={list.map((x) => ({ value: x.id, label: name(x) }))} onChange={(v) => { chosen[c.id] = v!; changed(); }} width="100%" /></div><span />
      </div>
      <div className="row"><Button id="pinfollow" size="sm" variant="primary" icon={ico(Route)} label={t("pinFollow")} isDisabled={ro || !quad || !now(target) || !!following || starting || (draft?.id === c.id && draft.saved === undefined)}
        onClick={() => follow({ id: c.id, target: target.id, corners: round(quad!), at: st.t, revision: Math.max(S().revision, (draft?.id === c.id && draft.saved) || 0) })} /></div>
      <div className="mut">{t(on && now(target) ? "pinFollowHint" : "pinNeedsBoth")}</div>
    </>
  );
}

export function PinPanel({ c, ro }: { c: Clip; ro: boolean }) {
  useChannel("t");
  const { lt, on } = clipTime(c), pinned = isPinned(c), pending = !!(c.pending as Dict | undefined)?.pin_to;
  const blocked: Key | null = c.motion ? "pinNoMotion" : c.fit === "blur" ? "pinNoBlur" : !on ? "pinOffClip" : null;
  const here = pinned && keyed(c) && on ? keysOf(c)?.some((k) => near(k[0], lt)) : undefined;
  return (
    <div id="pinpanel" className="col">
      {!pinned && <>
        <div className="row"><Button id="pinon" size="sm" icon={ico(PinIcon)} label={t("pinOn")} isDisabled={ro || !!blocked} onClick={() => pinOn(c)} /></div>
        <div className="mut">{t(blocked ?? "pinWhat")}</div>
      </>}
      {pinned && <>
        <div className="mut">{t(on ? "pinDrag" : "pinOffClip")}</div>
        {keyed(c) && on && <div id="pinkeyed">{t(here ? "pinKeyChange" : "pinKeyAdd", lt.toFixed(2))}</div>}
        {pending ? null : <Follow c={c} ro={ro} lt={lt} on={on} />}
      </>}
      {pending && <div id="pinpending" className="col">
        <div>{t("pinPending")}</div>
        <div className="row"><Button id="pindrop" size="sm" label={t("pinDrop")} isDisabled={ro} onClick={() => { ops([{ op: "update_clip", id: c.id, set: { pending: null } }], "unpin " + c.id); }} /></div>
      </div>}
      <Found c={c} />
      {pinned && <div className="row"><Button id="pinoff" size="sm" variant="ghost" icon={ico(PinOff)} label={t("unpin")} isDisabled={ro || following?.id === c.id} onClick={() => unpin(c)} /></div>}
    </div>
  );
}
