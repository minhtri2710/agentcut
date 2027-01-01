// The page's entry point: draws the page with React and the Astryx design system from st, and follows the server's event stream.
import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ArrowLeftRight, AudioLines, Bot, Captions, Clapperboard, Download, Film, History as HistoryIcon, Images, LayoutGrid, LayoutTemplate, ListChecks, Redo2, Sparkles, SwatchBook, Type, Undo2 , Volume2 } from "lucide-react";
import { hist } from "./history.ts";
import { getLang, setLang, t, type Key, type Lang } from "./i18n.ts";
import type { LibraryKind } from "../library-kinds.ts";
import { Frame, ico, LangSwitch } from "./kit.tsx";
import { Side } from "./inspector.tsx";
import { startPrepare, startRender, startSheet } from "./jobs.ts";
import { Chat } from "./chat.tsx";
import { Dashboard } from "./dashboard.tsx";
import { ExportDialog, openExport } from "./export.tsx";
import { PassagesDialog } from "./passages.tsx";
import { ShortsDialog } from "./shorts.tsx";
import { TemplateDialog } from "./templates.tsx";
import { MotionDialog } from "./motion.tsx";
import { MatchDialog } from "./match.tsx";
import { ZoomDialog } from "./zoom.tsx";
import { Library } from "./library.tsx";
import { Sounds } from "./sounds.tsx";
import { Media } from "./media.tsx";
import { Review } from "./review.tsx";
import { History } from "./activity.tsx";
import { Transcript } from "./transcript.tsx";
import { browserKey, initKeyboard } from "./keyboard.ts";
import { show } from "./messages.ts";
import { $, changed, layoutChanged, onChange, st } from "./state.ts";
import { connect } from "./stream.ts";
import { Timeline } from "./timeline.tsx";
import { applyLayout, isOpen, toggle } from "./layout.ts";
import { Divider, StatusLine } from "./workspace.tsx";
import { TaskCenter } from "./taskcenter.tsx";
import { Commands, CommandsButton, KeyHelp } from "./commands.tsx";
import { requestFrame } from "./frame.ts";
import { onUnconfirmedWrite } from "./api.ts";
import { reloadState } from "./sync.ts";
import { Viewer } from "./viewer.tsx";

function switchLang(l: Lang) { setLang(l); document.documentElement.lang = l; changed(); }

function Header() {
  const S = st.S, last = (l: { label?: string }[]) => l[l.length - 1]?.label || "";
  const errors = S ? S.errors || 0 : 0, warnings = S ? S.warnings || 0 : 0;
  return (
    <header id="top">
      <span className="brand"><span className="logo">{ico(Clapperboard)}</span><b id="name">{S ? S.timeline.name || t("untitled") : "AgentCut"}</b></span>
      <span className="mut mono" id="rev">{S ? t("rev", S.revision, S.timeline.settings.width, S.timeline.settings.height, S.timeline.settings.fps) : ""}</span>
      <span className="sep" />
      <span className="hgroup">
        <IconButton id="undo" size="sm" variant="ghost" label={t("undo")} tooltip={t("undoTitle", S ? last(S.history.undo) : "Cmd/Ctrl+Z")} icon={ico(Undo2)}
          isDisabled={!!S && !S.history.undo.length} onClick={() => hist("undo")} />
        <IconButton id="redo" size="sm" variant="ghost" label={t("redo")} tooltip={t("redoTitle", S ? last(S.history.redo) : "Shift+Cmd/Ctrl+Z")} icon={ico(Redo2)}
          isDisabled={!!S && !S.history.redo.length} onClick={() => hist("redo")} />
      </span>
      <span className="sep" />
      <StatusLine />
      <span id="issues" className="mut" title={t("issues", errors, warnings)}>{S && <><span className="dot" style={{ background: errors ? "#ff6b6b" : warnings ? "#ffd166" : "#3ddc97" }} />{t("issues", errors, warnings)}</>}</span>
      <TaskCenter />
      <CommandsButton />
      <LangSwitch onPick={switchLang} />
      <span className="sep" />
      <IconButton id="sheet" size="sm" variant="ghost" label={t("sheet")} tooltip={t("sheet")} icon={ico(LayoutGrid)} isDisabled={st.sheeting} onClick={startSheet} />
      <CheckboxInput id="draft" size="sm" label={t("draft")} value={st.draft} onChange={(v) => { st.draft = v; changed(); }} />
      <Button id="render" size="sm" icon={ico(Film)} label={t("render")} tooltip={t("renderTitle")} isDisabled={st.rendering} onClick={() => startRender()} />
      <Button id="exportb" size="sm" variant="primary" icon={ico(Download)} label={t("exportBtn")} tooltip={t("exportTitleTip")} isDisabled={st.rendering} onClick={openExport} />
    </header>
  );
}

/** the model download dialog: opened when st.consent is set; only its confirm button downloads. The dialog is the answer to the
 *  refusal: Escape and Cancel say that nothing was downloaded, never the refusal itself (it speaks of CLI flags and a file's path) */
let consentGo = false;
function Consent() {
  const err = st.consent;
  const closed = (open: boolean) => {
    if (open || !st.consent) return;
    const e = st.consent, go = consentGo;
    st.consent = null; consentGo = false; changed();
    if (go) (e.retry ?? startPrepare)((e.models || []).map((m) => m.model)); else show("ok", t(e.retry ? "followDeclined" : "consentDeclined"));
  };
  return (
    <Dialog id="consent" isOpen={!!err} onOpenChange={closed} width={440}>
      <DialogHeader title={t(err?.retry ? "followConsentTitle" : "consentTitle")} subtitle={t("consentNote")} />
      <div className="eform">
      <ul id="clist">{(err?.models || []).map((m) => <li key={m.model}>{m.model + " (" + [m.approx_mb ? "~" + m.approx_mb + " MB" : "", m.python_packages ? t("consentPackages", m.python_packages.download_mb, m.python_packages.disk_mb) : ""].filter(Boolean).join(" + ") + ")"}</li>)}</ul>
      <div className="dactions">
        <Button id="cno" label={t("cancel")} onClick={() => closed(false)} />
        <Button id="cgo" data-autofocus variant="primary" label={t(err?.retry ? "followConsentGo" : "consentGo")} onClick={() => { consentGo = true; closed(false); }} />
      </div>
      </div>
    </Dialog>
  );
}

/** The left panel: CapCut's tool strip (an icon over its name) and the tool's panel. The library's kinds are tools of their own, as in CapCut
 *  (Text, Effects, Transitions, Filters, Captions); `lib` is the library kind the panel shows. */
const LIB_TABS: Record<LibraryKind, { label: Key; icon: typeof Type }> = {
  text: { label: "railText", icon: Type }, effect: { label: "railEffects", icon: Sparkles }, transition: { label: "railTransitions", icon: ArrowLeftRight },
  look: { label: "railFilters", icon: SwatchBook }, caption: { label: "railCaptions", icon: Captions }, motion: { label: "railMotion", icon: Clapperboard },
};
const TABS = [
  { id: "media", label: () => t("media"), icon: Images, body: Media },
  ...(Object.entries(LIB_TABS) as [LibraryKind, (typeof LIB_TABS)[LibraryKind]][]).map(([kind, x]) => ({ id: "lib-" + kind, label: () => t(x.label), icon: x.icon, body: () => <Library only={[kind]} /> })),
  { id: "templates", label: () => t("railTemplates"), icon: LayoutTemplate, body: () => <Library only={[]} templates /> },
  { id: "sounds", label: () => t("railSounds"), icon: Volume2, body: Sounds },
  { id: "transcript", label: () => t("transcript"), icon: AudioLines, body: Transcript },
  { id: "chat", label: () => t("railAgent"), icon: Bot, body: Chat },
  { id: "review", label: () => t("review"), icon: ListChecks, body: Review },
  { id: "history", label: () => t("history"), icon: HistoryIcon, body: History },
];

/** the rail as a vertical tab list: Up/Down move to the next tool and open it, Home/End to the first and last; Tab leaves the list */
function railKeys(e: React.KeyboardEvent) {
  const i = TABS.findIndex((x) => x.id === st.tab), n = TABS.length;
  const j = e.key === "ArrowDown" ? (i + 1) % n : e.key === "ArrowUp" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
  if (j < 0 || browserKey(e)) return;
  e.preventDefault();
  st.tab = TABS[j].id; changed();
  requestAnimationFrame(() => document.getElementById("tab-" + TABS[j].id)?.focus());
}

function Left() {
  const tab = TABS.find((x) => x.id === st.tab) || TABS[0];
  const [open, setOpen] = useState(false);
  const showTab = (id: string) => { st.tab = id; changed(); setOpen(true); if (!isOpen("lw")) toggle("lw"); }; // a hidden tools panel opens on a pick
  return (
    <aside id="left" data-open={open} onKeyDown={(e) => {
      if (e.key === "Escape" && !e.defaultPrevented && open && matchMedia("(max-width:1100px)").matches) {
        setOpen(false); $("panel-toggle").focus();
      }
    }}>
      <button id="panel-toggle" type="button" aria-controls="lpanel" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "closePanels" : "openPanels")}</button>
      <nav id="rail" role="tablist" aria-orientation="vertical" onKeyDown={(e) => { railKeys(e); if (e.defaultPrevented) { setOpen(true); if (!isOpen("lw")) toggle("lw"); } }}>
        {TABS.map((x) => (
          <button key={x.id} id={"tab-" + x.id} type="button" role="tab" className="rbtn" aria-controls="lpanel" aria-selected={x === tab} tabIndex={x === tab ? 0 : -1} title={x.label()} onClick={() => showTab(x.id)}>
            {ico(x.icon)}<span>{x.label()}</span>
          </button>
        ))}
      </nav>
      <div id="lpanel" role="tabpanel" aria-labelledby={"tab-" + tab.id}>
        <div className="phead">{tab.label()}</div>
        <tab.body />
      </div>
    </aside>
  );
}

function App() {
  const [, redraw] = useState(0);
  useLayoutEffect(() => onChange(() => redraw((n) => n + 1)), []);
  return (
    <Frame>
      <Header />
      <div id="main"><Left /><Divider k="lw" /><Viewer /><Divider k="rw" /><Side /></div>
      <Divider k="th" />
      <Timeline />
      <Consent />
      <ExportDialog />
      <ShortsDialog />
      <PassagesDialog />
      <TemplateDialog />
      <MotionDialog />
      <MatchDialog />
      <ZoomDialog />
      <Commands />
      <KeyHelp />
      <div id="msg" role="status" aria-live="polite" onClick={(e) => { e.currentTarget.className = ""; }} />
    </Frame>
  );
}

document.documentElement.lang = getLang();
const root = createRoot($("app"));
if ($("app").dataset.dashboard !== undefined) root.render(<Dashboard />); // a folder of projects: the server has no project of its own
else startEditor();

function startEditor() {
  flushSync(() => root.render(<App />)); // drawn before the stream opens: its first error writes into the message box the page draws
  initKeyboard();
  applyLayout();
  onUnconfirmedWrite(() => { reloadState().catch(() => { /* the server is away: the stream's reconnect sends the state */ }); });
  window.addEventListener("resize", () => { applyLayout(); layoutChanged(); changed(); requestFrame(); });
  connect();
}
