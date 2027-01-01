// The inspector's CapCut tabs: the fields people reach for, grouped (Basic, Audio, Speed, Animation, Colour), each a labelled slider with its number
// and, for an animatable field, a keyframe diamond. Every edit is the update_clip (or set_keyframes) the JSON tab would send.
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { Slider } from "@astryxdesign/core/Slider";
import { Switch } from "@astryxdesign/core/Switch";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Diamond } from "lucide-react";
import type { ReactNode } from "react";
import { denoiseStrength } from "../audiofx.ts";
import { LOOKS } from "../color.ts";
import { linkedAudio } from "../schema.ts";
import { smoothEstimate, smoothPlan } from "../smooth.ts";
import { VISUAL_TYPES } from "../clip-types.ts";
import { isPinned, PINNABLE } from "../pin.ts";
import { PinPanel } from "./pin.tsx";
import { blendsFrom } from "../pair.ts";
import { PAIR } from "./view.ts";
import { api, ops } from "./api.ts";
import { useFieldDraft } from "./field-draft.tsx";
import { fail, show } from "./messages.ts";
import { t, type Key } from "./i18n.ts";
import { kfAt, kfBase, near, packKf, pts, type Kf } from "./keyframes.ts";
import { blurOnEnter, ico, Num } from "./kit.tsx";
import { own } from "../own.ts";
import { Placement } from "./placement.tsx";
import { changed, S, st, trackOf, useChannel, V } from "./state.ts";
import { FORM } from "./tables.ts";
import { dur, start } from "./time.ts";
import type { Clip, Dict } from "./types.ts";

const set = (c: Clip, s: Dict) => ops([{ op: "update_clip", id: c.id, set: s }], "update " + c.id);
const editOp = (c: Clip, set: Dict) => ({ op: "update_clip", id: c.id, set });
const draftNum = (text: string) => {
  const n = text.trim() ? Number(text) : NaN;
  if (!Number.isFinite(n)) throw { code: "bad_value", message: t("fieldNumber") };
  return n;
};

/** the clip's local time at the playhead, inside the clip */
const localT = (c: Clip) => { const v = V(); return +Math.max(0, Math.min(dur(c), (st.t - v.off) / v.k - start(c))).toFixed(3); };

/** the keyframe diamond of an animatable prop: hollow with no keys, cyan with keys, gold with a key at the playhead; a click adds or removes that key
 *  (a new key takes the curve's value there, else the clip's own value: kfBase, as the More tab's "+ key" does) */
function KeyDiamond({ c, prop, ro }: { c: Clip; prop: string; ro: boolean }) {
  useChannel("t"); // gold when a key sits at the playhead
  const list = pts((c.keyframes || {})[prop]), lt = localT(c), here = list.findIndex((q) => near(q[0], lt));
  const toggle = async () => {
    let first = list.length ? kfAt(list, lt) : kfBase(c, prop, S().timeline.settings);
    // a first x/y key takes where the clip is drawn now (Premiere, Final Cut and CapCut start a key at the current value). A position preset hangs on the
    // layer's rendered size, which only the server knows; the renderer replaces only the keyed axis, so the preset still places the other one.
    // The write carries the revision the server measured at: an edit that landed meanwhile makes it a conflict, never a stale overwrite.
    if (here < 0 && !list.length && (prop === "x" || prop === "y") && c.position && c[prop] === undefined) {
      const at = await api("/api/placed", { id: c.id, t: lt }).catch((e) => { fail(e); return null; });
      if (!at) return;
      return ops([{ op: "set_keyframes", id: c.id, prop, keyframes: packKf([[lt, at[prop], undefined]]) }], "keyframes " + c.id + "." + prop, at.revision);
    }
    const next: Kf[] = here >= 0 ? list.filter((_, i) => i !== here) : list.concat([[lt, first, undefined]]);
    ops([{ op: "set_keyframes", id: c.id, prop, keyframes: packKf(next) }], "keyframes " + c.id + "." + prop);
  };
  const label = here >= 0 ? t("kfRemoveHere", prop) : t("kfAddHere", prop);
  return <button type="button" className={"kfd" + (here >= 0 ? " at" : list.length ? " on" : "")} title={label} aria-label={label} disabled={ro} onClick={toggle}>{ico(Diamond)}</button>;
}

/** One row: label, slider + number, and the keyframe diamond when the prop animates. The value commits when the drag ends or the number is typed.
 *  min, max, step and def are in the units the row shows (read maps the stored value to them, write maps back). */
function Prop({ c, k, label, min, max, step, def, ro, anim, read = (v) => v, write = (v) => v, unit = "" }: {
  c: Clip; k: string; label: string; min: number; max: number; step: number; def: number; ro: boolean; anim?: string;
  read?: (v: number) => number; write?: (v: number) => unknown; unit?: string;
}) {
  const stored = typeof c[k] === "number" ? read(c[k]) : k === "x" || k === "y" ? kfBase(c, k, S().timeline.settings) : def;
  const animated = !!anim && !!(c.keyframes || {})[anim];
  const field = useFieldDraft(String(stored), (raw) => editOp(c, { [k]: write(draftNum(raw)) }), "update " + c.id, animated);
  const v = Number(field.text);
  return (
    <div className="prop" data-prop={k}>
      <label>{label}</label>
      <div className="pval">
        <Slider label={label} isLabelHidden valueDisplay="none" min={min} max={max} step={step} value={Math.max(min, Math.min(max, Number.isFinite(v) ? v : stored))} isDisabled={ro || animated || field.saving}
          onChange={(x: number) => field.edit(String(x))} onChangeEnd={(x: number) => { field.edit(String(x)); field.commit(false, String(x)); }} />
        <NumEdit label={label} step={step} field={field} disabled={ro || animated} />
      </div>
      {anim ? <KeyDiamond c={c} prop={anim} ro={ro} /> : <span>{unit}</span>}
    </div>
  );
}

/** a named-value field as a list (none clears it) */
function Choice({ c, k, label, list, ro, read = (x) => x, write = (x) => x }: { c: Clip; k: string; label: string; list: string[]; ro: boolean; read?: (x: unknown) => unknown; write?: (x: string | null) => unknown }) {
  const v = read(c[k]);
  return (
    <div className="prop"><label>{label}</label>
      <div className="pval one"><Selector label={label} isLabelHidden size="sm" hasClear value={typeof v === "string" ? v : null} options={list} hasSearch={list.length > 12} isDisabled={ro} onChange={(x) => set(c, { [k]: write(x) })} width="100%" /></div><span />
    </div>
  );
}

function NumEdit({ field, step, label, disabled }: { field: ReturnType<typeof useFieldDraft>; step: number; label: string; disabled: boolean }) {
  return <><Num aria-label={label} step={step} value={field.text} disabled={disabled} readOnly={field.saving} onKeyDown={blurOnEnter}
    onChange={(e) => field.edit(e.currentTarget.value)} onBlur={(e) => {
      if (!Number.isFinite(e.currentTarget.valueAsNumber)) field.discard();
      else field.commit();
    }} />{field.feedback}</>;
}

/** noise reduction as a switch: on with any strength (audiofx.ts denoiseStrength), the clip's own or its track's; off over a track that sets it is an explicit false */
const denoiseOn = (v: unknown) => denoiseStrength(v) > 0;

function Denoise({ c, label, ro }: { c: Clip; label: string; ro: boolean }) {
  const inherited = denoiseOn(trackOf(c.id)?.denoise), v = c.denoise === undefined ? inherited : denoiseOn(c.denoise);
  return <div className="prop" data-prop="denoise"><label>{label}</label><div className="pval one"><Switch label={label} isLabelHidden size="sm" value={v} isDisabled={ro}
    onChange={(x) => set(c, { denoise: x ? (inherited ? null : true) : inherited ? false : null })} /></div><span /></div>;
}

function Toggle({ c, k, label, ro }: { c: Clip; k: string; label: string; ro: boolean }) {
  const on = !!FORM.onUnlessFalse[k]?.includes(c.type), v = on ? c[k] !== false : c[k] === true;
  return <div className="prop"><label>{label}</label><div className="pval one"><Switch label={label} isLabelHidden size="sm" value={v} isDisabled={ro} onChange={(x) => set(c, { [k]: on ? (x ? null : false) : x || null })} /></div><span /></div>;
}

/** smooth slow motion: offered on a slowed clip, with what to look for where it is chosen */
function SmoothSlow({ c, ro }: { c: Clip; ro: boolean }) {
  const slow = !!(c.keyframes || {}).speed || Number(c.speed ?? 1) < 1, on = c.smooth_slow_motion === true;
  const a = st.S?.timeline.assets[c.asset] as unknown as Dict | undefined, plan = on && a ? smoothPlan(c, a, dur(c), st.S!.timeline.settings.fps) : null;
  const cost = plan && smoothEstimate(a!.width, a!.height, plan.frames * plan.factor);
  return <div id="smoothslow">
    <Toggle c={c} k="smooth_slow_motion" label={t("pSmooth")} ro={ro || (!slow && !on)} />
    <div className="mut">{t(slow || on ? "smoothWarn" : "smoothNeedsSlow")}</div>
    {cost && <div className="mut">{t("smoothCost", cost.seconds, cost.mb)}</div>}
  </div>;
}

/** voice or music only (separate_audio's field), which model separates it, and for roformer what that costs on this computer */
function Stem({ c, ro }: { c: Clip; ro: boolean }) {
  const a = st.S?.timeline.assets[c.asset];
  if (!a?.has_audio && a?.kind !== "audio") return null;
  // the clips separate_audio changes: a video's detached audio is what is heard, so the choice is read from it and written through the op
  const linked = c.type === "video" ? linkedAudio(...([st.S!.timeline, c] as unknown as Parameters<typeof linkedAudio>)) : [], { stem, stem_model } = linked[0]?.[1] ?? c;
  const separate = (x: Dict) => ops([{ op: "separate_audio", id: c.id, ...x }], "update " + c.id);
  const v = S().voice, hq = stem_model === "roformer", secs = a.duration ?? dur(c);
  const row = (k: string, label: string, list: ReactNode) => <div className="prop" data-prop={k}><label>{label}</label><div className="pval one">{list}</div><span /></div>;
  return <div id="stem">
    {row("stem", t("pStem"), <Selector label={t("pStem")} isLabelHidden size="sm" hasClear value={stem ?? null} isDisabled={ro} width="100%"
      options={[{ value: "voice", label: t("stemVoice") }, { value: "music", label: t("stemMusic") }]} onChange={(x) => separate(x ? { stem: x } : { off: true })} />)}
    {stem && row("stem_model", t("pStemModel"), <Selector label={t("pStemModel")} isLabelHidden size="sm" value={hq ? "roformer" : "spleeter"} isDisabled={ro} width="100%"
      options={[{ value: "spleeter", label: t("stemSpleeter") }, { value: "roformer", label: t("stemRoformer") }]} onChange={(x) => separate({ stem, model: x })} />)}
    {stem && hq && <>
      <div className="mut">{t("voiceWhen")}</div>
      {v.blocked ? <div className="mut" role="alert">{t(v.blocked === "memory" ? "voiceNoMemory" : "voiceNoPlatform")}</div>
        : <div className="mut">{t("voiceCost", Math.round(v.load_s + secs * v.rate), v.memory_gb, Math.max(1, Math.round(secs * v.mb_per_s)))} {t(v.gpu ? "voiceGpu" : "voiceCpu")}</div>}
      <div className="mut">{t("voiceLicence")}</div>
    </>}
  </div>;
}

/** a transition plays into a clip from the clip pair.ts names, on a track the renderer draws (view.ts PAIR: pair.ts with the page's clip times);
 *  a transition already there can always be cleared */
const pairsWithPrevious = (c: Clip) => {
  const tr = trackOf(c.id), i = tr ? tr.clips.indexOf(c) : -1;
  return !!tr && !tr.hidden && (tr.kind ?? "video") !== "audio" && i >= 0 && !!blendsFrom(tr, i, PAIR);
};
const hasPrevious = (c: Clip) => !!c.transition || pairsWithPrevious(c);

/** the transition into the clip, set with add_transition: on a track that is not magnetic it also moves the clip to overlap the one before by its length */
function TransitionPick({ c, ro }: { c: Clip; ro: boolean }) {
  const v = named(c.transition), pairs = pairsWithPrevious(c); // with no clip to blend from, a transition left by a removed clip can only be cleared
  return (
    <div className="prop" data-prop="transition"><label>{t("pTransition")}</label>
      <div className="pval one"><Selector label={t("pTransition")} isLabelHidden size="sm" hasClear value={typeof v === "string" ? v : null} options={pairs ? FORM.enums.transition : typeof v === "string" ? [v] : []} hasSearch isDisabled={ro}
        // another type is a type-only edit (length, easing, the clip's place and the track's order stay); a new one is add_transition, which makes the overlap
        onChange={(x) => ops([x && c.transition
          ? { op: "update_clip", id: c.id, set: { transition: typeof c.transition === "object" ? { type: x } : x } }
          : { op: "add_transition", to: c.id, type: x ?? "none" }], "transition " + c.id)} width="100%" /></div><span />
    </div>
  );
}

const visual = (c: Clip) => VISUAL_TYPES.has(c.type);
const sounds = (c: Clip) => c.type === "video" || c.type === "audio" || c.type === "compound";
const named = (x: unknown) => (typeof x === "string" ? x : x && typeof x === "object" ? (x as Dict).type : undefined);

function Group({ title, children }: { title: Key; children: React.ReactNode }) {
  return <div className="pgroup"><div className="ihead">{t(title)}</div>{children}</div>;
}

export const PROP_TABS = [
  { id: "basic", label: "tabBasic" as Key, has: (c: Clip) => c.type !== "gap" },
  { id: "audio", label: "tabAudio" as Key, has: sounds },
  { id: "speed", label: "tabSpeed" as Key, has: (c: Clip) => c.type === "video" || c.type === "audio" || c.type === "compound" || c.type === "lottie" },
  { id: "anim", label: "tabAnim" as Key, has: visual },
  { id: "color", label: "tabColor" as Key, has: (c: Clip) => c.type === "video" || c.type === "image" },
];

export function PropTab({ c, tab, ro }: { c: Clip; tab: string; ro: boolean }) {
  const W = S().timeline.settings.width, H = S().timeline.settings.height, g = (c.color && typeof c.color === "object" ? c.color : {}) as Dict;
  const grade = (k: string, label: string) => { const [min, max, def] = FORM.gradeRanges[k]; return (
    <div className="prop" key={k}><label>{label}</label>
      <div className="pval"><GradeSlider c={c} k={k} min={min} max={max} base={own(LOOKS, g.look)?.[k] ?? def} value={typeof g[k] === "number" ? g[k] : own(LOOKS, g.look)?.[k] ?? def} ro={ro} label={label} /></div><span />
    </div>
  ); };
  if (tab === "basic") return (
    <>
      {c.type === "text" && (
        <Group title="grpText">
          <TextBox c={c} ro={ro} />
          <Prop c={c} k="font_size" label={t("pSize")} min={8} max={400} step={1} def={72} ro={ro} />
          <Choice c={c} k="align" label={t("pAlign")} list={FORM.enums.align} ro={ro} />
        </Group>
      )}
      {(c.type === "text" || c.type === "captions") && !isPinned(c) && <Group title="grpPlace"><Placement c={c} ro={ro} /></Group>}
      {PINNABLE.has(c.type) && <Group title="grpPin"><PinPanel c={c} ro={ro} /></Group>}
      {visual(c) && (
        <Group title="grpTransform">
          {!isPinned(c) && <>
            <Prop c={c} k="scale" label={t("pScale")} min={5} max={500} step={1} def={100} ro={ro} anim="scale" read={(v) => v * 100} write={(v) => +(v / 100).toFixed(4)} unit="%" />
            <Prop c={c} k="x" label="X" min={0} max={W} step={1} def={W / 2} ro={ro} anim="x" />
            <Prop c={c} k="y" label="Y" min={0} max={H} step={1} def={H / 2} ro={ro} anim="y" />
            <Prop c={c} k="rotation" label={t("pRotate")} min={-180} max={180} step={1} def={0} ro={ro} anim="rotation" unit="°" />
          </>}
          <Prop c={c} k="opacity" label={t("pOpacity")} min={0} max={100} step={1} def={100} ro={ro} anim="opacity" read={(v) => v * 100} write={(v) => +(v / 100).toFixed(3)} unit="%" />
        </Group>
      )}
      {(c.type === "video" || c.type === "image") && <Group title="grpZoom"><div><Button id="zoombtn" size="sm" label={t("zmButton")} isDisabled={ro} onClick={() => { st.zoom = c.id; changed(); }} /></div></Group>}
      {visual(c) && (
        <Group title="grpBlend">
          <Choice c={c} k="blend" label={t("pBlend")} list={FORM.enums.blend} ro={ro} />
          {(c.type === "video" || c.type === "image") && <Choice c={c} k="fit" label={t("pFit")} list={FORM.enums.fit} ro={ro} />}
          {!isPinned(c) && <Choice c={c} k="position" label={t("pPosition")} list={FORM.enums.position} ro={ro} />}
        </Group>
      )}
      <Group title="grpClip"><Toggle c={c} k="enabled" label={t("pEnabled")} ro={ro} /></Group>
    </>
  );
  if (tab === "audio" && c.type === "compound") return ( // a compound mixes its clips at one static gain (no fades, effects or volume keys)
    <Group title="tabAudio">
      <Prop c={c} k="volume" label={t("pVolume")} min={FORM.ranges.volume[0] * 100} max={FORM.ranges.volume[1] * 100} step={1} def={100} ro={ro} read={(v) => v * 100} write={(v) => +(v / 100).toFixed(3)} unit="%" />
      <Toggle c={c} k="muted" label={t("pMute")} ro={ro} />
    </Group>
  );
  if (tab === "audio") return (
    <Group title="tabAudio">
      <Prop c={c} k="volume" label={t("pVolume")} min={FORM.ranges.volume[0] * 100} max={FORM.ranges.volume[1] * 100} step={1} def={100} ro={ro} anim="volume" read={(v) => v * 100} write={(v) => +(v / 100).toFixed(3)} unit="%" />
      <Prop c={c} k="fade_in" label={t("pFadeIn")} min={0} max={10} step={0.1} def={0} ro={ro} unit="s" />
      <Prop c={c} k="fade_out" label={t("pFadeOut")} min={0} max={10} step={0.1} def={0} ro={ro} unit="s" />
      <Prop c={c} k="pan" label={t("pPan")} min={-1} max={1} step={0.05} def={0} ro={ro} />
      <Prop c={c} k="pitch" label={t("pPitch")} min={-12} max={12} step={1} def={0} ro={ro} />
      <Toggle c={c} k="muted" label={t("pMute")} ro={ro} />
      <Denoise c={c} label={t("pDenoise")} ro={ro} />
      <Choice c={c} k="eq" label="EQ" list={FORM.enums.eq} ro={ro} read={named} />
      <Choice c={c} k="compressor" label={t("pCompressor")} list={FORM.enums.compressor} ro={ro} read={named} />
      <Stem c={c} ro={ro} />
    </Group>
  );
  if (tab === "speed") return (
    <Group title="tabSpeed">
      <Prop c={c} k="speed" label={t("pSpeed")} min={FORM.ranges.speed[0]} max={FORM.ranges.speed[1]} step={0.05} def={1} ro={ro || !!(c.keyframes || {}).speed} unit="×" />
      {c.type === "video" && <Toggle c={c} k="reverse" label={t("pReverse")} ro={ro} />}
      {(c.type === "video" || c.type === "lottie") && <Toggle c={c} k="loop" label={t("pLoop")} ro={ro} />}
      {(c.keyframes || {}).speed && <div className="mut">{t("speedRamp")}</div>}
      {c.type === "video" && <SmoothSlow c={c} ro={ro} />}
    </Group>
  );
  if (tab === "anim") return (
    <>
      <Group title="grpIn"><Choice c={c} k="enter" label={t("pIn")} list={FORM.enums.enter} ro={ro} read={named} /></Group>
      <Group title="grpOut"><Choice c={c} k="exit" label={t("pOut")} list={FORM.enums.exit} ro={ro} read={named} /></Group>
      <Group title="grpLoop"><Choice c={c} k="motion" label={t("pMotion")} list={FORM.enums.motion} ro={ro} read={named} /></Group>
      <Group title="grpBlur">
        <div className="prop"><label>{t("pThisClip")}</label><div className="pval one"><BlurPick c={c} ro={ro} label={t("grpBlur")} id="pblur" /></div><span /></div>
      </Group>
      {hasPrevious(c) && <Group title="grpTransition"><TransitionPick c={c} ro={ro} /></Group>}
    </>
  );
  return (
    <>
      <Group title="grpLook">
        <div className="prop"><label>{t("pLook")}</label>
          <div className="pval one"><Selector label={t("pLook")} isLabelHidden size="sm" hasClear value={typeof g.look === "string" ? g.look : null} options={FORM.enums.look} isDisabled={ro} onChange={(x) => set(c, { color: { look: x } })} width="100%" /></div><span />
        </div>
      </Group>
      <Group title="grpAdjust">
        {grade("exposure", t("cExposure"))}
        {grade("contrast", t("cContrast"))}
        {grade("saturation", t("cSaturation"))}
        {grade("vibrance", t("cVibrance"))}
        {grade("temperature", t("cTemperature"))}
        {grade("tint", t("cTint"))}
      </Group>
      <Group title="grpMatch"><MatchColor c={c} ro={ro} /></Group>
    </>
  );
}

/** a clip's motion_blur: on or off whatever the video's setting, or (cleared) following it */
export function BlurPick({ c, ro, label, id }: { c: Clip; ro: boolean; label: string; id: string }) {
  const video = t(S().timeline.settings.motion_blur ? "blurOn" : "blurOff");
  return <Selector id={id} label={label} isLabelHidden size="sm" hasClear isDisabled={ro} width="100%" placeholder={t("blurFollows", video)}
    value={typeof c.motion_blur === "boolean" ? String(c.motion_blur) : null} options={[{ value: "true", label: t("blurOn") }, { value: "false", label: t("blurOff") }]}
    onChange={(x) => set(c, { motion_blur: x === null ? null : x === "true" })} />;
}

/** match_color: picking the clip to look like applies it from the whole pictures, and the answer says how far to trust it; the button picks areas (match.tsx) */
function MatchColor({ c, ro }: { c: Clip; ro: boolean }) {
  const others = V().tracks.flatMap((tr) => tr.clips).filter((x) => x.id !== c.id && (x.type === "video" || x.type === "image")).map((x) => x.id);
  const match = (to: string) => {
    show("ok", t("matchRunning"));
    ops([{ op: "match_color", id: c.id, to }], "match colour " + c.id).then((r) => {
      const res = r?.results?.[0];
      if (res) show(res.confidence === "low" || !res.changed ? "err" : "ok", t(!res.changed ? "matchNone" : res.confidence === "low" ? "matchLow" : "matchEstimate"));
    });
  };
  return (
    <>
      <div className="prop"><label>{t("pMatch")}</label>
        <div className="pval one"><Selector label={t("pMatch")} isLabelHidden size="sm" hasClear value={null} options={others} isDisabled={ro || !others.length} onChange={(x) => x && match(x)} width="100%" /></div><span />
      </div>
      <div><Button id="matchparts" size="sm" label={t("matchParts")} isDisabled={ro || !others.length} onClick={() => { st.match = c.id; changed(); }} /></div>
    </>
  );
}

/** a colour grade number: merged into the grade by update_clip; the look's value (else the neutral one) is the base, and setting it back clears the override */
function GradeSlider({ c, k, min, max, base, value, ro, label }: { c: Clip; k: string; min: number; max: number; base: number; value: number; ro: boolean; label: string }) {
  const field = useFieldDraft(String(value), (raw) => {
    const x = draftNum(raw);
    return editOp(c, { color: { [k]: x === base ? null : +x.toFixed(3) } });
  }, "update " + c.id);
  const v = Number(field.text);
  return (
    <>
      <Slider label={label} isLabelHidden valueDisplay="none" min={min} max={max} step={0.01} value={Math.max(min, Math.min(max, Number.isFinite(v) ? v : value))} isDisabled={ro || field.saving}
        onChange={(x: number) => field.edit(String(x))} onChangeEnd={(x: number) => { field.edit(String(x)); field.commit(false, String(x)); }} />
      <NumEdit label={label} step={0.01} field={field} disabled={ro} />
    </>
  );
}

/** a text clip's words: committed when the box is left */
function TextBox({ c, ro }: { c: Clip; ro: boolean }) {
  const field = useFieldDraft(String(c.text ?? ""), (text) => editOp(c, { text }), "update " + c.id);
  return <><TextArea label={t("grpText")} isLabelHidden rows={3} value={field.text} isDisabled={ro || field.saving} onChange={field.edit} onBlur={() => field.commit()} />{field.feedback}</>;
}
