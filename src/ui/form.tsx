import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ops } from "./api.ts";
import { fieldValue } from "./edits.ts";
import { useFieldDraft } from "./field-draft.tsx";
import { t, type Key } from "./i18n.ts";
import { FORM } from "./tables.ts";
import { fail } from "./messages.ts";
import { BlurPick } from "./props.tsx";
import { trackOf } from "./state.ts";
import type { Clip } from "./types.ts";


/** fields the form leaves to the JSON tab: written by ops (group, pending, timed_for, words, tracks), keyframes (their own editor), corners (placed on the picture, not typed), or only meaningful when adding (preset, src) */
const SKIP = new Set(["id", "type", "group", "pending", "keyframes", "timed_for", "words", "tracks", "preset", "src", "corners"]);

/** the field's value as the input shows it: an object a list cannot show is left to the JSON tab */
const shown = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** one field edit = the update_clip the JSON tab would send for it */
function setField(c: Clip, set: Record<string, unknown>) { ops([{ op: "update_clip", id: c.id, set }], "update " + c.id); }

function commit(c: Clip, k: string, types: string[], raw: string, wrap = (v: unknown) => ({ [k]: v }) as Record<string, unknown>) {
  let v: unknown;
  try { v = fieldValue(types, raw); } catch (e) { return fail(e as { code: string; message: string }); }
  setField(c, wrap(v));
}

/** a text field that commits when the edit is done (Enter or leaving it), and only when the text changed */
function TextField({ c, id, label, value, ro, build }: { c: Clip; id: string; label: string; value: unknown; ro: boolean; build: (raw: string) => Record<string, unknown> }) {
  const field = useFieldDraft(shown(value), (raw) => ({ op: "update_clip", id: c.id, set: build(raw) }), "update " + c.id);
  if (!field.hasDraft && value !== null && typeof value === "object") return <span className="mut">{t("jsonEdit")}</span>;
  const done = () => field.commit();
  return <><TextInput id={id} size="sm" label={label} isLabelHidden value={field.text} isDisabled={ro || field.saving} hasSpellCheck={false} onChange={field.edit} onBlur={done} onEnter={done} />{field.feedback}</>;
}

/** One row: a list for a field with named values, a checkbox for a boolean, else a text box. */
function Field({ c, k, types, doc, ro, value, wrap }: { c: Clip; k: string; types: string[]; doc: string; ro: boolean; value: unknown; wrap?: (v: unknown) => Record<string, unknown> }) {
  const list = FORM.enums[k], id = "f-" + k;
  const onSet = (raw: string) => commit(c, k, types, raw, wrap);
  let input;
  if (k === "motion_blur") input = <BlurPick c={c} ro={ro} label={k} id={id} />; // unset is a third state: it follows the video
  else if (list && (value === undefined || value === null || typeof value === "string"))
    input = <Selector id={id} size="sm" label={k} isLabelHidden isDisabled={ro} hasClear value={(value as string | undefined) ?? null} options={list} hasSearch={list.length > 12}
      onChange={(v) => onSet(v ?? "")} width="100%" />;
  else if (types.length === 1 && types[0] === "boolean") {
    const on = !!FORM.onUnlessFalse[k]?.includes(c.type); // a field that is on unless set false: unchecking writes false, checking drops the field
    input = <CheckboxInput id={id} size="sm" label={k} isLabelHidden isDisabled={ro} value={on ? value !== false : value === true} onChange={(x) => onSet(x ? (on ? "" : "true") : (on ? "false" : ""))} />;
  }
  else if (types.some((x) => x === "number" || x === "string" || x === "boolean"))
    input = <TextField c={c} id={id} label={k} value={value} ro={ro} build={(raw) => (wrap ?? ((v) => ({ [k]: v })))(fieldValue(types, raw))} />;
  else input = <span className="mut">{value === undefined ? t("jsonOnly") : t("jsonEdit")}</span>; // an object or list: edited in the JSON tab
  return <div className="frow" title={doc}><label htmlFor={id}>{k}</label>{input}</div>;
}

export function ClipForm({ c, ro }: { c: Clip; ro: boolean }) {
  const magnetic = !!trackOf(c.id)?.magnetic;
  return (
    <div id="cform">
      {(FORM.types[c.type] || []).map(([sec, keys]) => (
        <Collapsible key={sec} trigger={<span className="ihead">{t(`sec_${sec}`)}</span>}>
          <div className="fsec">
            {keys.filter((k) => !SKIP.has(k)).map((k) => {
              const [types, doc] = FORM.fields[sec][k];
              if (sec === "media" && k === "color") { // the colour grade: one row per numeric field, merged into the grade by update_clip
                const g = (c.color && typeof c.color === "object" ? c.color : {}) as Record<string, unknown>;
                return FORM.grade.map(([gk, gdoc]) => (
                  <Field key={c.id + ".color." + gk} c={c} k={gk} types={gk === "look" ? ["string"] : ["number"]} doc={gdoc} ro={ro} value={g[gk]}
                    wrap={(v) => ({ color: { [gk]: v } })} />
                ));
              }
              return <Field key={c.id + "." + k} c={c} k={k} types={types} doc={doc} ro={ro || (k === "start" && magnetic)} value={c[k]} />;
            })}
          </div>
        </Collapsible>
      ))}
    </div>
  );
}
