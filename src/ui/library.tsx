import { Item } from "@astryxdesign/core/Item";
import { LayoutTemplate } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ops } from "./api.ts";
import { libEdit } from "./edits.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, findClip, st, V } from "./state.ts";
import { start } from "./time.ts";
import type { Clip } from "./types.ts";

/** the drag type that carries "kind/name" of a library item to a clip or a lane */
export const LIB_DRAG = "application/x-agentcut-library";

/** put a library item on clip c (null: nothing selected), or say it does not go there */
export function applyLib(kind: string, name: string, c: Clip | null) {
  const op = libEdit(kind, name, c);
  if (!op) return fail({ code: "bad_target", message: t(c ? "libNotFor" : "libPick", name, c ? c.type : "") });
  ops([op], kind + " " + name + (c ? " on " + c.id : ""));
}

type Saved = { id: string; name: string; duration: number };
function SavedTemplates({ off }: { off: boolean }) {
  const [items, setItems] = useState<Saved[]>([]), [busy, setBusy] = useState(false), [target, setTarget] = useState("main");
  const nameField = useRef<HTMLInputElement>(null);
  const read = (signal?: AbortSignal) => fetch("/api/templates", { signal }).then((r) => r.json()).then((r) => {
    if (!r.ok) throw r.error;
    setItems(r.templates);
  }).catch((e) => { if (!signal?.aborted) fail(e); });
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal);
    return () => controller.abort();
  }, []);
  const ids = st.picked.length ? st.picked : st.sel ? [st.sel] : [];
  const targets = (st.S?.timeline.tracks ?? []).filter((tr) => tr.kind !== "audio" && !tr.locked);
  const track = targets.find((tr) => tr.id === target) ?? targets[0];
  return <section aria-label={t("tplSaved")} className="tpllist">
    <strong>{t("tplSaved")}</strong>
    <form className="tpllist" onSubmit={async (e) => {
      e.preventDefault();
      if (off || busy || !ids.length || !st.templateName.trim()) return;
      nameField.current?.focus();
      setBusy(true);
      const name = st.templateName;
      try {
        if (await ops([{ op: "save_template", name, ids }], t("tplSave"))) {
          if (st.templateName === name) { st.templateName = ""; changed(); }
          await read();
        }
      } finally { setBusy(false); }
    }}>
      <label htmlFor="saved-template-name">{t("tplName")}</label>
      <input ref={nameField} id="saved-template-name" value={st.templateName} maxLength={120} onChange={(e) => { st.templateName = e.target.value; changed(); }} />
      <button type="submit" disabled={off || busy || !ids.length || !st.templateName.trim()}>{t("tplSave")}</button>
    </form>
    {items.length > 0 && <div className="tpllist">
      <label htmlFor="saved-template-track">{t("tplTarget")}</label>
      <select id="saved-template-track" value={track?.id ?? ""} disabled={off || !track} onChange={(e) => setTarget(e.target.value)}>
        {targets.map((tr) => <option key={tr.id} value={tr.id}>{tr.id}</option>)}
      </select>
      {items.map((item) => <Item key={item.id} data-saved-template={item.id} density="compact" startContent={ico(LayoutTemplate)}
        label={item.name} description={t("tplInsert", item.duration)} isDisabled={off || !track || busy} onClick={async () => {
          if (!track || busy) return;
          const index = track.clips.findIndex((c) => start(c) >= st.t);
          setBusy(true);
          try { await ops([{ op: "insert_template", template: item.id, track: track.id, ...(track.magnetic ? { index: index < 0 ? track.clips.length : index } : { at: st.t }) }], item.name); }
          finally { setBusy(false); }
        }} />)}
    </div>}
  </section>;
}

/** the library items of these kinds as a grid of stills (one rail tab per kind, as CapCut has), or the templates */
export function Library({ only, templates }: { only: string[]; templates?: boolean }) {
  const c = st.S && st.sel && !V().nested ? findClip(st.sel) : null, off = !st.S || V().nested;
  return (
    <div id="library" className="pbody">
      <div className="mut">{templates ? t("tplHint") : t("libHint")}</div>
      {only.map((kind) => (
        <div key={kind} className="lgrid">
          {(LIB[kind] || []).map((name) => (
            <button key={name} type="button" className="litem" data-lib={kind + "/" + name} draggable title={name} disabled={off}
              onClick={() => applyLib(kind, name, c)} onDragStart={(e) => { e.dataTransfer.setData(LIB_DRAG, kind + "/" + name); e.dataTransfer.effectAllowed = "copy"; }}>
              <img src={"/api/library/" + kind + "/" + name} alt="" loading="lazy" />
              <span>{name}</span>
            </button>
          ))}
        </div>
      ))}
      {templates && (
        <div className="tpllist">
          <SavedTemplates off={off} />
          {Object.entries(TPL).map(([name, tp]) => (
            <Item key={name} data-template={name} density="compact" startContent={ico(LayoutTemplate)} label={name} description={tp.doc} descriptionLines={2}
              isDisabled={off} onClick={() => { st.template = name; changed(); }} />
          ))}
        </div>
      )}
    </div>
  );
}
