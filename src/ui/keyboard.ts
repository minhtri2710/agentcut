import { actionFor, runAction } from "./actions.ts";
import { exitFocus } from "./layout.ts";
import { select, V } from "./state.ts";
import { focusClip } from "./timeline.tsx";
import { clipOrder } from "./view.ts";

/** the control holds focus from the keyboard: :focus-visible, and no mouse press since the last Tab (a key press after a click makes the clicked control :focus-visible too) */
let mouseFocus = false; // which came last: a mouse press (true) or Tab (false)
const kbFocus = (n: Element) => !mouseFocus && n.matches(":focus-visible");

/** a key with Cmd/Ctrl/Alt is the browser's (Back, Forward, word and line deletes): the page's key handlers (the document's, the rail's, the transcript's) leave it alone;
 *  the page's own modified shortcuts are named where they are handled (Cmd/Ctrl+Z and Cmd/Ctrl+K in actions.ts, Cmd/Ctrl+Enter in the chat box). Shift is the page's. */
export const browserKey = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean }) => e.metaKey || e.ctrlKey || e.altKey;

/** the keys a control reached with the keyboard keeps: it activates with Space and Enter and moves with the arrows; a list (combobox) also jumps by letter */
const CONTROL_KEYS = new Set([" ", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
/** a held key repeats only the commands that step (a frame, the zoom); a held L or J does not run up the speed */
const REPEATS = new Set(["prev", "next", "back10", "fwd10", "zin", "zout"]);

/** Left / Right walk the clips in time order, Enter or Space selects the focused one (a click does the same) */
function clipKey(e: KeyboardEvent, n: HTMLElement) {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(n.dataset.id!); return; }
  const order = clipOrder(V()), i = order.map((c) => c.id).indexOf(n.dataset.id!), next = order[i + (e.key === "ArrowLeft" ? -1 : 1)];
  e.preventDefault();
  if (!next) return;
  n.tabIndex = -1;
  focusClip(next.id);
}

export function initKeyboard() {
  document.addEventListener("mousedown", () => { mouseFocus = true; }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Tab") mouseFocus = false; }, true);
  document.addEventListener("keydown", (e) => {
    const g = e.target as HTMLElement;
    // an open dialog (the palette and the shortcut list too) owns the keys, as does a text field and a composition in progress (IME)
    if (document.querySelector("dialog[open]") || g.tagName === "TEXTAREA" || g.tagName === "INPUT" || g.isContentEditable || e.isComposing) return;
    if (e.key === "Escape" && !e.defaultPrevented && exitFocus()) { e.preventDefault(); return; } // Escape leaves a focus mode
    const a = actionFor(e);
    if (a && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runAction(a); return; } // the page's own modified shortcuts work on a focused control too
    if (browserKey(e)) return; // on a clip too
    if (g.classList && g.classList.contains("clip") && (e.key === "Enter" || e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === " ") && kbFocus(g)) return clipKey(e, g);
    // a control reached with the keyboard keeps its own keys; one clicked with the mouse does not, so Space still plays. A slider's and a divider's keys are their own either way.
    if (g.getAttribute("role") === "slider" || g.getAttribute("role") === "separator") return;
    if ((g.tagName === "BUTTON" || g.tagName === "SELECT" || g.tagName === "A" || /^(button|combobox|tab|radio|option|checkbox|switch)$/.test(g.getAttribute("role") || "")) && kbFocus(g)
      && (CONTROL_KEYS.has(e.key) || g.tagName === "SELECT" || /^(combobox|option)$/.test(g.getAttribute("role") || ""))) return;
    if (!a) return;
    // the page owns its keys: the browser's own arrow scroll would also slide the timeline under the playhead
    e.preventDefault();
    if (!e.repeat || REPEATS.has(a.id)) runAction(a);
  });
}
