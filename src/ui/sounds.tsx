// The Sounds tab: the synthesized effects (sfx.ts). Listen plays the effect with the fields as they are (made by the server, nothing written);
// Add is one add_sound_effect at the playhead, one undo step.
import { Button } from "@astryxdesign/core/Button";
import { Play, Plus } from "lucide-react";
import { ops } from "./api.ts";
import { SFX, SFX_KINDS, SFX_PITCH, SFX_VARIATIONS, type SfxKind } from "../sfx.ts";
import { t } from "./i18n.ts";
import { ico, Num } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, st, V } from "./state.ts";
import { OwnSounds } from "./soundbank.tsx";

/** what the fields hold, as typed: empty is the op's own default */
const typed = { duration: {} as Partial<Record<SfxKind, string>>, variation: "", pitch: "" };

const request = (kind: SfxKind) => Object.fromEntries(Object.entries({ duration: typed.duration[kind], variation: typed.variation, pitch: typed.pitch })
  .filter((x): x is [string, string] => !!x[1]).map(([k, v]) => [k, Number(v)]));

let player: HTMLAudioElement | null = null;
async function listen(kind: SfxKind) {
  player?.pause();
  const r = await fetch("/api/sfx?" + new URLSearchParams({ kind, ...Object.fromEntries(Object.entries(request(kind)).map(([k, v]) => [k, String(v)])) }));
  if (!r.ok) return fail((await r.json()).error);
  if (player) URL.revokeObjectURL(player.src);
  player = new Audio(URL.createObjectURL(await r.blob()));
  await player.play();
}

export function Sounds() {
  const off = !st.S || V().nested;
  const field = (label: string, value: string, set: (v: string) => void, more: { min: number; max: number; step: number | "any"; placeholder: string }) => (
    <label className="nfield">{label}<Num {...more} value={value} onChange={(e) => { set(e.currentTarget.value); changed(); }} /></label>
  );
  return (
    <div id="sounds" className="pbody">
      <div className="mut">{t("sfxHint")}</div>
      <div className="sfxshared">
        {field(t("sfxVariation"), typed.variation, (v) => { typed.variation = v; }, { min: 1, max: SFX_VARIATIONS, step: 1, placeholder: "1" })}
        {field(t("sfxPitch"), typed.pitch, (v) => { typed.pitch = v; }, { min: -SFX_PITCH, max: SFX_PITCH, step: "any", placeholder: "0" })}
      </div>
      <ul className="sfxlist">
        {SFX_KINDS.map((kind) => (
          <li key={kind} data-sfx={kind}>
            <b>{t(`sfx_${kind}`)}</b> <span className="mut">{t(`sfxDoc_${kind}`)}</span>
            <div className="sfxrow">
              {field(t("sfxLength"), typed.duration[kind] ?? "", (v) => { typed.duration[kind] = v; }, { min: SFX[kind].min, max: SFX[kind].max, step: "any", placeholder: String(SFX[kind].def) })}
              <Button size="sm" className="sfxlisten" icon={ico(Play)} label={t("momListen")} onClick={() => { listen(kind).catch(fail); }} />
              <Button size="sm" className="sfxadd" variant="primary" icon={ico(Plus)} label={t("sfxAdd")} isDisabled={off}
                onClick={() => { ops([{ op: "add_sound_effect", kind, at: +st.t.toFixed(3), ...request(kind) }], "sound " + kind); }} />
            </div>
          </li>
        ))}
      </ul>
      <OwnSounds />
    </div>
  );
}
