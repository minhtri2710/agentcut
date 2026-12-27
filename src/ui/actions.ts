// The page's commands in one list: the keyboard (keyboard.ts), the command palette and the shortcut help (commands.tsx) read it, so the key the help
// shows is the key that runs the command. A command that cannot run now says why (off) instead of doing nothing.
import { ops } from "./api.ts";
import { openExport } from "./export.tsx";
import { hist } from "./history.ts";
import { t, type Key } from "./i18n.ts";
import { reverseFloor, shuttle, startRender, startSheet, stopPlay, togglePlay } from "./jobs.ts";
import { show } from "./messages.ts";
import { changed, st, total } from "./state.ts";
import { alignAtPlayhead, alignOff, fitZoom, splitAtPlayhead, splitOff, zoomBy } from "./timeline.tsx";
import { clock } from "./view.ts";
import { fullScreen, step } from "./viewer.tsx";

/** keys: the shortcut as the design system's Kbd reads it ("j", "shift+z", "mod+k"; mod is Cmd on Apple platforms, Ctrl elsewhere) */
export type Action = { id: string; group: Key; label: Key; keys?: string; off?: () => Key | null; run: () => void };

const noProject = (): Key | null => (st.S ? null : "noState");
const noTimeline = (): Key | null => noProject() ?? (total() > 0 ? null : "emptyTitle");
const at = () => +st.t.toFixed(3);
const tc = (x: number) => clock(x, st.S!.timeline.settings.fps);

/** I and O: a mark at the playhead; a mark that would end the range before it starts drops the other one */
function markIn() { const a = at(); st.range = { a, b: st.range.b !== null && st.range.b > a ? st.range.b : null }; changed(); show("ok", t("markedIn", tc(a))); }
function markOut() { const b = at(); st.range = { a: st.range.a !== null && st.range.a < b ? st.range.a : null, b }; changed(); show("ok", t("markedOut", tc(b))); }
function clearMarks() { st.range = { a: null, b: null }; changed(); show("ok", t("marksCleared")); }
const open = (k: "palette" | "help") => () => { st[k] = true; changed(); };

export const ACTIONS: Action[] = [
  { id: "play", group: "grpPlayback", label: "aPlay", keys: "space", off: noTimeline, run: () => togglePlay() },
  { id: "reverse", group: "grpPlayback", label: "aReverse", keys: "j", off: () => noTimeline() ?? (!st.reverse && st.t <= reverseFloor() + 1e-6 ? "offAtStart" : null), run: () => shuttle(-1) },
  { id: "stop", group: "grpPlayback", label: "stop", keys: "k", run: () => stopPlay() },
  { id: "forward", group: "grpPlayback", label: "aForward", keys: "l", off: noTimeline, run: () => shuttle(1) },
  { id: "prev", group: "grpPlayback", label: "prevFrame", keys: "left", run: () => step(-1) },
  { id: "next", group: "grpPlayback", label: "nextFrame", keys: "right", run: () => step(1) },
  { id: "back10", group: "grpPlayback", label: "aBack10", keys: "shift+left", run: () => step(-10) },
  { id: "fwd10", group: "grpPlayback", label: "aFwd10", keys: "shift+right", run: () => step(10) },
  { id: "in", group: "grpMarks", label: "aMarkIn", keys: "i", off: () => noTimeline() ?? (st.t >= total() ? "offAtEnd" : null), run: markIn },
  { id: "out", group: "grpMarks", label: "aMarkOut", keys: "o", off: () => noTimeline() ?? (st.t <= 0 ? "offAtStart" : null), run: markOut },
  { id: "clear", group: "grpMarks", label: "aClearMarks", off: () => (st.range.a === null && st.range.b === null ? "offNoMarks" : null), run: clearMarks },
  { id: "marker", group: "grpMarks", label: "aMarker", keys: "m", off: noProject, run: () => { ops([{ op: "add_marker", t: at() }], "marker"); } },
  { id: "split", group: "grpEdit", label: "toolSplit", keys: "s", off: () => noProject() ?? splitOff(), run: () => splitAtPlayhead() },
  { id: "align", group: "grpEdit", label: "toolAlign", off: () => noProject() ?? alignOff(), run: () => alignAtPlayhead() },
  { id: "undo", group: "grpEdit", label: "undo", keys: "mod+z", run: () => hist("undo") },
  { id: "redo", group: "grpEdit", label: "redo", keys: "shift+mod+z", run: () => hist("redo") },
  { id: "zin", group: "grpView", label: "zoomIn", keys: "plus", run: () => zoomBy(1.5) },
  { id: "zout", group: "grpView", label: "zoomOut", keys: "-", run: () => zoomBy(1 / 1.5) },
  { id: "fit", group: "grpView", label: "zoomFit", keys: "shift+z", off: noTimeline, run: () => fitZoom() },
  { id: "full", group: "grpView", label: "fullScreen", keys: "f", run: () => fullScreen() },
  { id: "palette", group: "grpGeneral", label: "aPalette", keys: "mod+k", run: open("palette") },
  { id: "help", group: "grpGeneral", label: "keysTitle", keys: "?", run: open("help") },
  { id: "export", group: "grpGeneral", label: "exportBtn", off: () => (st.rendering ? "offBusy" : null), run: () => openExport() },
  { id: "render", group: "grpGeneral", label: "render", off: () => (st.rendering ? "offBusy" : null), run: () => startRender() },
  { id: "sheet", group: "grpGeneral", label: "sheet", off: () => (st.sheeting ? "offBusy" : null), run: () => startSheet() },
];

/** run a command, or say why it cannot run now */
export function runAction(a: Action) {
  const why = a.off?.();
  if (why) show("err", t("cmdOff", t(a.label), t(why)));
  else a.run();
}

// A chord matches a keydown by the key's value: a letter in either case, a named key, or a character whose Shift depends on the layout
// (+ is Shift+= on a US keyboard, and = alone zooms in too; ? is Shift+/), for which Shift is not compared. Alt never matches: Alt+key is the browser's.
const NAMED: Record<string, string[]> = { space: [" "], left: ["ArrowLeft"], right: ["ArrowRight"], plus: ["+", "="], "-": ["-", "_"] };
const ANY_SHIFT = new Set(["plus", "-", "?"]);
const CHORDS = ACTIONS.filter((a) => a.keys).map((a) => {
  const p = a.keys!.split("+"), key = p[p.length - 1];
  return { a, names: NAMED[key] ?? [key], shift: ANY_SHIFT.has(key) ? null : p.includes("shift"), mod: p.includes("mod") };
});

/** the command this keydown is the shortcut of */
export function actionFor(e: KeyboardEvent): Action | undefined {
  if (e.altKey) return undefined;
  const mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return CHORDS.find((c) => c.mod === mod && (c.shift === null || c.shift === e.shiftKey) && c.names.includes(k))?.a;
}
