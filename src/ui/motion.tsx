import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Hammer } from "lucide-react";
import { api, appliedText, stamped } from "./api.ts";
import { type Key, t } from "./i18n.ts";
import { ico, Num, numOf } from "./kit.tsx";
import { fail, show } from "./messages.ts";
import { errText } from "./text.ts";
import { changed, findClip, st } from "./state.ts";
import { MOT } from "./tables.ts";
import type { ApiError, Dict } from "./types.ts";

const fileName = (p?: string) => (p || "").split(/[\\/]/).pop() || "";
type Spec = (typeof MOT)[string]["params"][string];
type Vals = Record<string, string | number | null>;

/** the form's starting values: the clip's stored params when editing, else each param's default */
function start(name: string, id?: string): Vals {
  const stored = id ? (findClip(id)?.composition?.params as Dict | undefined) : undefined;
  return Object.fromEntries(Object.entries(MOT[name].params).map(([k, d]) => [k, stored?.[k] ?? d.default ?? (d.type === "number" ? null : "")]));
}

// every word of the dialog comes from the page's language table, by composition and param name (tests/ui.ts checks that none is missing in either language)
const word = (prefix: string, k: string) => t((prefix + k) as Key);

/** one param's control, labelled for assistive tech */
function Field({ name, spec, val, set }: { name: string; spec: Spec; val: string | number | null; set: (v: string | number | null) => void }) {
  const label = word("motL_", name);
  if (spec.type === "enum") return <Selector htmlName={name} label={label} isLabelHidden size="sm" value={String(val ?? "")} options={spec.values!.map((v) => ({ value: v, label: word("motV_", v) }))} onChange={(v) => set(v ?? "")} />;
  if (spec.type === "number") return <Num name={name} aria-label={label} min={spec.min} max={spec.max} step="any" value={val ?? ""} onChange={(e) => set(numOf(e.currentTarget))} />;
  if (spec.type === "path") {
    const imgs = st.S ? Object.entries(st.S.timeline.assets).filter(([, a]) => a.kind === "image").map(([id, a]) => ({ value: id, label: fileName(a.path) || id })) : [];
    return <Selector htmlName={name} label={label} isLabelHidden size="sm" value={String(val ?? "")} options={[{ value: "", label: t("tplNoPick") }, ...imgs]} onChange={(v) => set(v ?? "")} />;
  }
  return <TextInput htmlName={name} label={label} isLabelHidden size="sm" hasSpellCheck={false} value={String(val ?? "")} onChange={set} />; // text, color
}

/** a composition's params as a dialog: Add is one add_composition at the playhead, Save one update_composition; both are one undo step */
export function MotionDialog() {
  const m = st.motion, def = m ? MOT[m.name] : null;
  const [vals, setVals] = useState<Vals>({}), [err, setErr] = useState(""), [opened, setOpened] = useState<{ rev: number; stored: Dict } | null>(null);
  // the form is made from the project as it is when the dialog opens, and a save is sent against that revision: if an agent changed the project since, the server answers "conflict" and nothing is overwritten
  useEffect(() => { if (m && def) { setVals(start(m.name, m.id)); setErr(""); setOpened({ rev: st.S?.revision ?? -1, stored: (m.id ? findClip(m.id)?.composition?.params : undefined) ?? {} }); } }, [m?.name, m?.id]);
  const close = () => { st.motion = null; changed(); };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!m || !def) return;
    // a cleared optional field is sent as null in an edit (it goes back to its default, a caption or role is removed); an add leaves it out
    const params: Dict = {};
    for (const [k, v] of Object.entries(vals)) {
      if (v !== "" && v !== null && v !== undefined) params[k] = v;
      else if (m.id && opened && opened.stored[k] !== undefined) params[k] = null;
    }
    const body = { ops: [m.id ? { op: "update_composition", id: m.id, params } : { op: "add_composition", name: m.name, params, at: +st.t.toFixed(3) }], label: (m.id ? "motion edit " + m.id : "motion " + m.name) };
    (m.id && opened && opened.rev >= 0 ? api("/api/ops", { ...body, revision: opened.rev }) : stamped("/api/ops", body)).then((r) => {
      show("ok", appliedText(r));
      close();
    }, (x: ApiError) => { fail(x); setErr(x.code === "conflict" ? t("motStale") : errText(x)); });
  };
  return (
    <Dialog id="mot" isOpen={!!def} onOpenChange={(o) => { if (!o) close(); }} purpose="form" width={560}>
      {def && <DialogHeader title={word("motName_", m!.name)} subtitle={word("motDoc_", m!.name)} onOpenChange={(o) => { if (!o) close(); }} />}
      {def && (
        <form className="eform" key={m!.name + m!.id} onSubmit={submit}>
          {Object.entries(def.params).map(([k, spec]) => (
            <div key={k} className="targ" data-arg={k}>
              <div className="tlabel"><b>{spec.required ? t("tplRequired", word("motL_", k)) : word("motL_", k)}</b> <span className="mut">{word("motD_", k)}</span></div>
              <Field name={k} spec={spec} val={vals[k]} set={(v) => setVals((o) => ({ ...o, [k]: v }))} />
            </div>
          ))}
          {err && <div id="merr" role="alert"><Banner status="error" title={err} collapsible={false} /></div>}
          <div className="dactions">
            <Button label={t("cancel")} onClick={close} />
            <Button id="mgo" type="submit" variant="primary" icon={ico(Hammer)} label={m!.id ? t("motSave") : t("motAdd")} />
          </div>
        </form>
      )}
    </Dialog>
  );
}
