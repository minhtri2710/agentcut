// The person's own sound folders in the Sounds tab (soundbank.ts): name a folder, search it, listen, and add a result at the playhead as one undo step.
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { FolderPlus, Play, Plus, Search, X } from "lucide-react";
import { api, ops } from "./api.ts";
import { t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { fail } from "./messages.ts";
import { changed, st, V } from "./state.ts";
import type { Dict, Op } from "./types.ts";

/** the tab's fields and the last answer; kept while another tab shows */
const mine = { folder: "", query: "", folders: [] as string[], answer: null as Dict | null, busy: false, measuring: false, asked: false };

/** the search asked last: an earlier one stops asking */
let latest = 0;

/** Search, and while files remain unmeasured ask again: the server measures some more each time, and the list fills as it goes. */
async function search() {
  const run = ++latest, query = mine.query;
  mine.asked = mine.busy = true; changed();
  try {
    mine.folders = (await api("/api/sounds/folders")).folders; // listed even when the search fails, so a folder can be forgotten
    mine.answer = null;
    do {
      const answer = await api("/api/sounds/find", { query, limit: 20 });
      if (run !== latest) return;
      mine.answer = answer; mine.busy = false; mine.measuring = answer.remaining > 0; changed();
    } while (mine.measuring);
  }
  finally { if (run === latest) { mine.busy = mine.measuring = false; changed(); } }
}

async function folders(path: "add" | "remove", folder: string) {
  await api("/api/sounds/" + path, { path: folder });
  if (path === "add") mine.folder = "";
  await search();
}

let player: HTMLAudioElement | null = null;
async function listen(id: string) {
  player?.pause();
  const r = await fetch("/api/sounds/audio?" + new URLSearchParams({ id }));
  if (!r.ok) return fail((await r.json()).error);
  if (player) URL.revokeObjectURL(player.src);
  player = new Audio(URL.createObjectURL(await r.blob()));
  await player.play();
}

/** the op find_sounds gave, at the playhead: an effect's hit lands there, a bed or music starts there */
const placed = (op: Op): Op => ({ ...op, at: +st.t.toFixed(3) });

export function OwnSounds() {
  const off = !st.S || V().nested, a = mine.answer;
  if (!mine.asked) { mine.asked = true; search().catch(fail); }
  return (
    <section id="mysounds">
      <b>{t("mySounds")}</b>
      <div className="mut">{t("mySoundsHint")}</div>
      {mine.folders.map((f) => (
        <div className="sfxrow sfxfolder" key={f}>
          <span>{f}</span>
          <Button size="sm" className="sfxforget" icon={ico(X)} label={t("mySoundsForget")} isIconOnly isDisabled={mine.busy} onClick={() => { folders("remove", f).catch(fail); }} />
        </div>
      ))}
      <form className="sfxrow" onSubmit={(e) => { e.preventDefault(); if (mine.folder.trim()) folders("add", mine.folder).catch(fail); }}>
        <div className="sfxgrow"><TextInput id="sfxfolder" size="sm" label={t("mySoundsFolder")} isLabelHidden placeholder={t("mySoundsFolder")} hasSpellCheck={false} value={mine.folder} onChange={(v) => { mine.folder = v; changed(); }} width="100%" /></div>
        <Button size="sm" type="submit" className="sfxname" icon={ico(FolderPlus)} label={t("mySoundsAddFolder")} isDisabled={mine.busy || !mine.folder.trim()} />
      </form>
      {!!mine.folders.length && (
        <form className="sfxrow" onSubmit={(e) => { e.preventDefault(); search().catch(fail); }}>
          <div className="sfxgrow"><TextInput id="sfxquery" type="search" size="sm" label={t("mySoundsSearch")} isLabelHidden placeholder={t("mySoundsSearch")} value={mine.query} onChange={(v) => { mine.query = v; changed(); }} width="100%" /></div>
          <Button size="sm" type="submit" className="sfxfind" icon={ico(Search)} label={t("momFind")} isDisabled={mine.busy} />
        </form>
      )}
      <div className="mut sfxcount" role="status">
        {mine.busy ? t("mySoundsBusy") : a && mine.folders.length ? t("mySoundsCount", a.shown, a.total, a.catalogued) : ""}
        {mine.measuring && a && <div className="sfxmeasuring">{t("mySoundsMeasuring", a.catalogued, a.remaining)}</div>}
        {!mine.busy && a && a.failed + a.unsupported > 0 && <div title={(a.problems as Dict[]).map((p) => p.path + ": " + p.reason).join("\n")}>{t("mySoundsSkipped", a.failed, a.unsupported)}</div>}
      </div>
      <ul className="sfxlist">
        {(a?.results as Dict[] | undefined)?.map((r) => (
          <li key={r.id} data-sound={r.name}>
            <b>{r.name}</b> <span className="mut">{t(`sound_${r.kind as "one_shot"}`)} · {+r.seconds.toFixed(2)} s{r.tempo_bpm ? ` · ${Math.round(r.tempo_bpm)} BPM` : ""}</span>
            <div className="sfxrow">
              <Button size="sm" className="sfxlisten" icon={ico(Play)} label={t("momListen")} onClick={() => { listen(r.id).catch(fail); }} />
              <Button size="sm" className="sfxadd" variant="primary" icon={ico(Plus)} label={t("sfxAdd")} isDisabled={off} onClick={() => { ops([placed(r.op)], "sound " + r.name); }} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
