// The workspace's own controls: the three dividers (Astryx ResizeHandle driven by layout.ts), the layout buttons in the viewer's header, and the
// status line in the page header (status.ts says what it shows; each state that needs a hand carries its action).
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ResizeHandle, type ResizableProps } from "@astryxdesign/core/Resizable";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { Columns3, Focus, PanelBottom, PanelLeft, PanelRight, RotateCcw } from "lucide-react";
import { requestFrame } from "./frame.ts";
import { t, type Key } from "./i18n.ts";
import { startPrepare } from "./jobs.ts";
import { ico } from "./kit.tsx";
import { COLLAPSE, focusMode, isOpen, LIMIT, narrow, resetLayout, resetSize, resizeCancel, resizeEnd, resizeMove, resizeStart, setFocus, shown, toggle, type Size } from "./layout.ts";
import { fail } from "./messages.ts";
import { useChannel } from "./state.ts";
import { activity, clearWriteError, saveState, writeError, type Part } from "./status.ts";
import { connect } from "./stream.ts";
import { reloadState } from "./sync.ts";

const LABEL: Record<Size, Key> = { lw: "resizeTools", rw: "resizeInspector", th: "resizeTimeline" };

/** a divider: drag it, or focus it and use the arrows (Shift: bigger steps), Home and End; Enter shows or hides its panel, a double-click resets its size */
export function Divider({ k }: { k: Size }) {
  useChannel("layout");
  const open = isOpen(k), s = shown(), vertical = k === "th";
  const region: ResizableProps = {
    _size: open ? s[k] : 0, _isCollapsed: !open, _minSizePx: LIMIT[k][0], _maxSizePx: s.max[k], _snaps: [], _collapsedSize: COLLAPSE[k], _collapsible: false,
    _direction: vertical ? "vertical" : "horizontal", _isResizableProps: true,
    _onResizeStart: () => resizeStart(k), _onResizeMove: (d) => resizeMove(k, d), _onResizeEnd: resizeEnd, _onResizeCancel: resizeCancel,
  };
  return (
    <ResizeHandle id={"div-" + k} className="divider" direction={vertical ? "vertical" : "horizontal"} isReversed={k !== "lw"} hasDivider isAlwaysVisible={false}
      label={t(LABEL[k])} resizable={region} isDisabled={k === "lw" && narrow()}
      onDoubleClick={() => resetSize(k)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); toggle(k); } }} />
  );
}

/** the layout buttons: each panel shown or hidden, the two focus modes, and the reset */
export function LayoutControls() {
  useChannel("layout");
  const f = focusMode();
  const panel = (k: Size, id: string, icon: typeof PanelLeft, label: Key) => (
    <ToggleButton id={id} size="sm" isIconOnly icon={ico(icon)} label={t(label)} tooltip={t(label)} isPressed={isOpen(k) && !(k === "lw" && narrow())} isDisabled={k === "lw" && narrow()} onPressedChange={() => toggle(k)} />
  );
  return (
    <span className="lctl" role="group" aria-label={t("layout")}>
      {panel("lw", "lay-left", PanelLeft, "showTools")}
      {panel("th", "lay-tl", PanelBottom, "showTimeline")}
      {panel("rw", "lay-right", PanelRight, "showInspector")}
      <span className="sep" />
      <ToggleButton id="focus-viewer" size="sm" isIconOnly icon={ico(Focus)} label={t("focusViewer")} tooltip={t("focusViewer")} isPressed={f === "viewer"} onPressedChange={() => setFocus("viewer")} />
      <ToggleButton id="focus-tl" size="sm" isIconOnly icon={ico(Columns3)} label={t("focusTimeline")} tooltip={t("focusTimeline")} isPressed={f === "timeline"} onPressedChange={() => setFocus("timeline")} />
      <IconButton id="lay-reset" size="sm" variant="ghost" icon={ico(RotateCcw)} label={t("resetLayout")} tooltip={t("resetLayout")} onClick={resetLayout} />
    </span>
  );
}

const ACT: Record<NonNullable<Part["act"]>, { label: Key; run: () => void }> = {
  reload: { label: "stReload", run: () => { reloadState().then(clearWriteError, fail); } },
  reconnect: { label: "stReconnect", run: () => { clearWriteError(); connect(); } },
  details: { label: "stDetails", run: () => { const e = writeError(); if (e) fail(e); } },
  prepare: { label: "prepare", run: () => startPrepare() },
  retryPreview: { label: "stRetry", run: () => requestFrame() },
};

function Item({ p }: { p: Part }) {
  return (
    <span className={"wsi " + p.tone} data-state={p.id} title={p.title}>
      <span className="dot" aria-hidden="true" /><span className="wst">{p.text}</span>
      {p.act && <Button size="sm" variant="ghost" id={"st-" + p.act} label={t(ACT[p.act].label)} onClick={ACT[p.act].run} />}
    </span>
  );
}

/** the header's status: the save state, and what the preview and the jobs do now (announced only when it needs a hand: progress is not read out) */
export function StatusLine() {
  useChannel("status"); useChannel("jobs");
  const a = activity();
  return (
    <span id="wstatus">
      <span role="status" aria-live="polite"><Item p={saveState()} /></span>
      <span aria-live={a && a.tone !== "busy" ? "polite" : "off"}>{a && <Item p={a} />}</span>
    </span>
  );
}
