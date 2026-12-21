// The inspector's Placement (text and captions): a suggestion from suggest_layout (compose.ts) for the selected clip, with why it moves or why it cannot,
// what was not checked, and a before | after picture. Apply sends its batch at the revision it was measured on (one undoable edit; a newer revision is
// a conflict, never a silent write). The box the person pointed at (the chat's Point) can be kept clear.
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { LayoutTemplate } from "lucide-react";
import { api, ops } from "./api.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, st } from "./state.ts";
import type { Clip, Dict } from "./types.ts";

const place = { id: "", busy: false, result: null as Dict | null, keep: false };

function suggest(c: Clip) {
  const p = st.chat.point, protect = place.keep && p ? [{ region: p.region }] : undefined;
  place.id = c.id; place.busy = true; place.result = null; changed();
  api("/api/layout", { ids: [c.id], preview: true, protect }).then((r) => { if (place.id === c.id) place.result = r; }, fail).finally(() => { place.busy = false; changed(); });
}

const STATUS: Record<string, "success" | "warning" | "neutral"> = { ok: "success", move: "warning", no_fit: "warning", skipped: "neutral" };

export function Placement({ c, ro }: { c: Clip; ro: boolean }) {
  const r = place.id === c.id ? place.result : null, row = r ? (r.clips as Dict[]).find((x) => x.id === c.id) : null, stale = !!(r && st.S && st.S.revision !== r.revision);
  const pic = r && (r.previews as Dict[] | undefined)?.find((x) => x.id === c.id);
  return (
    <div id="placement" className="col">
      <div className="row wrap">
        <Button id="placesuggest" size="sm" icon={ico(LayoutTemplate)} label={place.busy && place.id === c.id ? t("placeBusy") : t("placeSuggest")} isLoading={place.busy && place.id === c.id} isDisabled={ro || place.busy} onClick={() => suggest(c)} />
        {st.chat.point && <CheckboxInput id="placekeep" size="sm" label={t("placeKeep")} value={place.keep} onChange={(v) => { place.keep = v; changed(); }} />}
      </div>
      {row && (
        <div className="placerow" data-status={row.status as string}>
          <div className="row"><Badge variant={STATUS[row.status as string] ?? "neutral"} label={t(("place_" + row.status) as "place_ok")} /><span className="mut mono">{row.suggested ? "y " + (row.current as Dict).y + "% → " + (row.suggested as Dict).y + "%" : ""}</span></div>
          <div>{row.reason as string}</div>
          {row.hint && <div className="mut">{t("fixHint", row.hint as string)}</div>}
          {((row.notes ?? []) as string[]).map((n, i) => <div key={i} className="mut pnote">{n}</div>)}
          {pic && <img id="placepic" alt={t("placePic")} src={pic.url as string} onClick={() => window.open(pic.url as string)} />}
          {row.status === "move" && <Button id="placeapply" size="sm" variant="primary" label={stale ? t("placeStale") : t("placeApply")} isDisabled={ro || stale}
            onClick={() => { ops(r!.ops as Dict[] as never, "suggest_layout " + c.id, r!.revision as number).then((x) => { if (x) { place.result = null; changed(); } }); }} />}
        </div>
      )}
    </div>
  );
}
