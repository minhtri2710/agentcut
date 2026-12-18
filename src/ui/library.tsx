import { Item } from "@astryxdesign/core/Item";
import { Clapperboard, LayoutTemplate } from "lucide-react";
import { ops } from "./api.ts";
import { DIRECTIONS } from "../directions.ts";
import { libEdit } from "./edits.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, findClip, st, V } from "./state.ts";
import { LIB, TPL } from "./tables.ts";
import type { Clip } from "./types.ts";
import type { LibraryKind } from "../library-kinds.ts";

/** the drag type that carries "kind/name" of a library item to a clip or a lane */
export const LIB_DRAG = "application/x-agentcut-library";

/** put a library item on clip c (null: nothing selected), or say it does not go there */
export function applyLib(kind: LibraryKind, name: string, c: Clip | null) {
  if (kind === "motion") { st.motion = { name }; changed(); return; }
  const op = libEdit(kind, name, c);
  if (!op) return fail({ code: "bad_target", message: t(c ? "libNotFor" : "libPick", name, c ? c.type : "") });
  ops([op], kind + " " + name + (c ? " on " + c.id : ""));
}

/** the library items of these kinds as a grid of stills (one rail tab per kind, as CapCut has), or the templates */
export function Library({ only, templates }: { only: LibraryKind[]; templates?: boolean }) {
  const c = st.S && st.sel && !V().nested ? findClip(st.sel) : null, off = !st.S || V().nested;
  return (
    <div id="library" className="pbody">
      <div className="mut">{templates ? t("tplHint") : only[0] === "motion" ? t("motHint") : t("libHint")}</div>
      {only.map((kind) => (
        <div key={kind} className="lgrid">
          {LIB[kind].map((name) => (
            <button key={name} type="button" className="litem" data-lib={kind + "/" + name} draggable title={name} disabled={off}
              onClick={() => applyLib(kind, name, c)} onDragStart={(e) => { e.dataTransfer.setData(LIB_DRAG, kind + "/" + name); e.dataTransfer.effectAllowed = "copy"; }}>
              <img src={"/api/library/" + kind + "/" + name} alt="" loading="lazy" />
              <span>{name}</span>
            </button>
          ))}
        </div>
      ))}
      {templates && (
        <div className="dirlist" aria-label={t("dirHead")}>
          <div className="mut">{t("dirHint")}</div>
          {Object.keys(DIRECTIONS).map((name) => (
            <Item key={name} data-direction={name} density="compact" startContent={ico(Clapperboard)} label={t(("dir_" + name) as "dir_tender")} description={t(("dirDoc_" + name) as "dirDoc_tender")} descriptionLines={2}
              isDisabled={off} onClick={() => { ops([{ op: "apply_direction", name }], "direction " + name); }} />
          ))}
        </div>
      )}
      {templates && (
        <div className="tpllist">
          {Object.entries(TPL).map(([name, tp]) => (
            <Item key={name} data-template={name} density="compact" startContent={ico(LayoutTemplate)} label={name} description={tp.doc} descriptionLines={2}
              isDisabled={off} onClick={() => { st.template = name; changed(); }} />
          ))}
        </div>
      )}
    </div>
  );
}
