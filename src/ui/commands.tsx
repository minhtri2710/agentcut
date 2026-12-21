// The command palette (Cmd/Ctrl+K) and the keyboard shortcut list (?): both read the commands of actions.ts, so every command the keyboard runs is
// found by name in the palette and listed with its key in the help. A command that cannot run now is listed with the reason, and running it says so.
import { CommandPalette } from "@astryxdesign/core/CommandPalette";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Kbd } from "@astryxdesign/core/Kbd";
import { createStaticSource } from "@astryxdesign/core/Typeahead";
import { Command } from "lucide-react";
import { ACTIONS, runAction, type Action } from "./actions.ts";
import { useMemo } from "react";
import { getLang, t } from "./i18n.ts";
import { ico } from "./kit.tsx";
import { changed, st } from "./state.ts";

type Item = { id: string; label: string; auxiliaryData: { group: string; a: Action } };

const close = (k: "palette" | "help") => { st[k] = false; changed(); };

export function Commands() {
  // the list is made when the palette opens, in the page's language, and kept while it is open (a redraw keeps what was typed); each row says at its draw whether it can run
  const lang = getLang();
  const source = useMemo(() => createStaticSource(ACTIONS.map((a): Item => ({ id: a.id, label: t(a.label), auxiliaryData: { group: t(a.group), a } })),
    { keywords: (x) => [x.id, x.auxiliaryData.a.keys ?? ""] }), [st.palette, lang]);
  return (
    <CommandPalette id="palette" isOpen={st.palette} label={t("aPalette")} width={520} searchSource={source}
      onOpenChange={(o) => { if (!o) close("palette"); }}
      onValueChange={(id) => { const a = ACTIONS.find((x) => x.id === id); if (a) setTimeout(() => runAction(a), 0); }} // after the palette has closed and given the focus back
      renderItem={(x: Item) => {
        const why = x.auxiliaryData.a.off?.();
        return <span className="cmd" data-id={x.id} data-off={why ? "true" : undefined}><span className="cmdl">{x.label}{why && <span className="mut"> · {t(why)}</span>}</span>{x.auxiliaryData.a.keys && <Kbd keys={x.auxiliaryData.a.keys} />}</span>;
      }} />
  );
}

/** the shortcut list, grouped as the palette groups the commands */
export function KeyHelp() {
  const groups = [...new Set(ACTIONS.filter((a) => a.keys).map((a) => a.group))];
  return (
    <Dialog id="keyhelp" isOpen={st.help} onOpenChange={(o) => { if (!o) close("help"); }} width={560}>
      <DialogHeader title={t("keysTitle")} subtitle={t("keysNote")} onOpenChange={(o) => { if (!o) close("help"); }} />
      <div className="keyhelp">
        {groups.map((g) => (
          <section key={g} aria-label={t(g)}>
            <h3>{t(g)}</h3>
            <dl>{ACTIONS.filter((a) => a.group === g && a.keys).map((a) => [<dt key={a.id + "k"}><Kbd keys={a.keys!} /></dt>, <dd key={a.id}>{t(a.label)}</dd>])}</dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

/** the header's way in for the mouse: the palette, which lists the shortcut list too */
export function CommandsButton() {
  return <IconButton id="cmdb" size="sm" variant="ghost" label={t("aPalette")} tooltip={t("aPalette") + " (" + t("keysTitle") + ": ?)"} icon={ico(Command)} onClick={() => { st.palette = true; changed(); }} />;
}
