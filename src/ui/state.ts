import { useSyncExternalStore } from "react";
import type { DragMode } from "./edits.ts";
import type { ApiError, Clip, Dict, Job, State, Track } from "./types.ts";
import { findIn, viewOf, type View } from "./view.ts";

export const LABEL = 156, LANE = 40, MAIN_LANE = 56; // px: the lane label column, a lane's height, the main (magnetic) lane's height

/** what the box under the batch shows: a render's progress, its result (with the file's URL), a contact sheet */
export type Out = { progress?: number; result?: Dict; url?: string; sheet?: string; coverage?: Dict };

/** The page's state, in one place: what the server last sent (S) and what only this page knows. Components read it; a change calls changed(). */
export const st = {
  S: null as State | null,
  firstPictureReady: false,
  V: null as View | null, // the tracks shown: the timeline, or an opened compound
  path: [] as string[], // the opened compounds, outermost first
  sel: null as string | null,
  picked: [] as string[], // shift-click multi-selection
  inspBase: "", // the text a draft in the inspector box is compared with to find what it changed: what the box was filled with, or what the last Apply sent
  inspSeen: "", // the clip as that draft knows it: when the project's is another one, someone else changed it
  inspFill: 0, // counts the fills of the box, so an answer that comes after another fill leaves it alone
  inspSaved: 0, // the revision the box's last Apply made, when that draft knew the clip as it was then (else 0: someone else's change is still not in the box)
  draft: true, // the header's Draft checkbox: the quick Render is a draft
  kfProp: "opacity",
  t: 0, // playhead, seconds
  pps: 80, // pixels per second
  prepJob: null as string | null,
  playJob: null as string | null,
  renderJob: null as string | null,
  prep: null as Job | "starting" | null, // the Prepare button's job while it runs
  needPrepare: false, // the viewer answered not_prepared, or shows repeated frames: offer Prepare
  smoothMissing: false, // the picture shown repeats frames: its smooth slow motion is not prepared
  play: null as { pct: number | null } | null, // a play draft being made (pct null: not started yet)
  playing: false, // the play draft is shown in <video>
  rate: 1, // the forward Play's speed (L again: 2, 4)
  reverse: 0, // the speed the playhead walks backwards at (J: 1, 2, 4), 0 when it does not
  range: { a: null as number | null, b: null as number | null }, // the in and out marks (I, O): what Play plays and the export dialog's range
  palette: false, // the command palette is open
  help: false, // the keyboard shortcut list is open
  starved: false, // the playing video waits for frames the render has not written yet
  rendering: false,
  exporting: false, // the export dialog is open
  match: null as string | null, // the clip whose colour match areas are being picked (match.tsx)
  zoom: null as string | null, // the clip whose zooms are being chosen (zoom.tsx)
  template: null as string | null, // the template whose dialog is open
  motion: null as { name: string; id?: string } | null, // the motion composition whose dialog is open: to add it, or (id) to edit that clip's params
  sheeting: false,
  out: null as Out | null,
  consent: null as (ApiError & { retry?: (models: string[]) => void }) | null, // the download the dialog asks about; retry: what the yes runs (else Prepare)
  drag: null as { id: string; mode: DragMode; dx: number } | null, // a clip being dragged, dx in px
  kfDrag: null as { id: string; kt: number; dx: number } | null, // a keyframe tick being dragged
  tab: "media", // the left panel's tab
  inspTab: "basic", // the inspector's tab (props.tsx PROP_TABS, or "more": every field, the JSON and the keyframe list)
  review: null as { busy: boolean; loop?: boolean; result?: Dict } | null, // the review panel's last run
  actOpen: null as string | null, // the History entry opened (activity.tsx: stack, revision, neighbour)
  actT: null as number | null, // the time the opened entry's before/after pictures show
  flash: null as { id: string; kind: string; track: string; t: number; end: number } | null, // a change the History jumped to, marked on the timeline
  mediaQuery: "",
  mediaKind: "" as "" | "video" | "image" | "audio" | "moments", // the Media tab's type filter (empty: every kind), or its moment search
  tx: {} as Record<string, { busy?: boolean; words?: { text: string; start: number; end: number }[]; transcript?: string; language?: string | null; speech?: number[][] | null }>, // transcripts by asset id and file path; speech: the runs between pauses (null: they could not be read)
  chat: { log: [] as Dict[], busy: false, engine: null as Dict | null, cli: null as string | null, model: null as Dict | null, review: false, modeSeq: -1, proposal: null as Dict | null, proposalSeq: -1, answering: false,
    limits: { range: false, clips: [] as string[], tracks: [] as string[] }, // what the next runs may change (sent with each message; the server enforces it)
    point: null as { revision: number; t: number; region: [number, number, number, number] } | null, pointing: false, consent: false }, // the frame a message points at, and the person's consent to share it // the chat panel: the events of this page's view of the conversation, an agent run going on, what CLI drives it
  txSel: null as { id: string; a: number; b: number } | null, // the transcript words picked in clip id: anchor and end
};

let redraw = () => {};
/** the page's root registers its redraw here */
export const onChange = (f: () => void) => { redraw = f; };
/** st changed: draw the page again */
export const changed = () => redraw();

// What changes many times a second is drawn by the components that show it, not by the page: the playhead (st.t: a drag, a playing video) and
// the progress of a job (st.play, st.prep, st.out while it runs), a waveform that arrived, the timeline's zoom and drawn range, a divider's drag (layout.ts),
// the workspace status (status.ts) and the import queue (uploads.ts). A change of either calls its channel; a component reads it through useChannel.
type Channel = "t" | "jobs" | "waves" | "zoom" | "pan" | "layout" | "status" | "queue" | "frame";
const subs: Record<Channel, Set<() => void>> = { t: new Set(), jobs: new Set(), waves: new Set(), zoom: new Set(), pan: new Set(), layout: new Set(), status: new Set(), queue: new Set(), frame: new Set() };
const ver: Record<Channel, number> = { t: 0, jobs: 0, waves: 0, zoom: 0, pan: 0, layout: 0, status: 0, queue: 0, frame: 0 };
const ping = (ch: Channel) => { ver[ch]++; subs[ch].forEach((f) => f()); };
/** st.t changed, and nothing else */
export const moved = () => ping("t");
/** a running job's progress changed, and nothing else */
export const progressed = () => ping("jobs");
/** an audio asset's waveform peaks arrived */
export const wavesLoaded = () => ping("waves");
/** st.pps changed: the timeline's scale */
export const zoomed = () => ping("zoom");
/** the timeline scrolled into another drawn range */
export const panned = () => ping("pan");
/** the workspace's arrangement changed (a divider moves) */
export const layoutChanged = () => ping("layout");
/** the workspace status changed */
export const statusChanged = () => ping("status");
/** the Media tab's import queue changed (a file's bytes, its state) */
export const queueChanged = () => ping("queue");
/** the viewer's picture settled or was replaced (frame.ts): what the pointed box is drawn over */
export const framed = () => ping("frame");
/** redraw this component when the channel changes */
export const useChannel = (ch: Channel) => useSyncExternalStore((f) => { subs[ch].add(f); return () => { subs[ch].delete(f); }; }, () => ver[ch]);

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export const S = (): State => st.S!;
export const V = (): View => st.V!;
export const total = (): number => (st.S ? st.S.duration : 0);
export const findClip = (id: string): Clip | null => findIn(V().tracks, id)?.c ?? null;
export const trackOf = (id: string): Track | null => findIn(V().tracks, id)?.tr ?? null;
/** the view of the shown tracks after the state or the opened path changed; a path that leads nowhere is cut */
export function refreshView() {
  const r = viewOf(S().timeline.tracks, st.path);
  st.path = r.path; st.V = r.view;
}

/** select a clip (or none): the inspector box shows it */
export function select(id: string | null) {
  st.sel = id;
  const c = id ? findClip(id) : null;
  $<HTMLTextAreaElement>("insp").value = st.inspBase = st.inspSeen = c ? JSON.stringify(c, null, 2) : "";
  st.inspFill++;
  changed();
}

/** open a compound clip by its id path (empty: the top level); the selection is cleared */
export function openPath(p: string[]) {
  st.path = p; st.sel = null; st.picked = []; refreshView(); select(null);
}
