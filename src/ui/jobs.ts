import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { OUT } from "./tables.ts";
import { droppedNote, fail, show } from "./messages.ts";
import { $, changed, LABEL, moved, progressed, st, total } from "./state.ts";
import type { Dict, Job } from "./types.ts";
import { requestFrame } from "./frame.ts";
import { detach, markCancelling, task, taskEvent, trackTask, waiting } from "./tasks.ts";

/** newest SSE event per job id: a job can settle before its POST response resolves, and the POST body is only the snapshot at start */
const lastJob: Record<string, Job> = {};

/** a "job" event from the server */
export function onJobEvent(j: Job) {
  taskEvent(j);
  lastJob[j.id] = j;
  const ids = Object.keys(lastJob);
  if (ids.length > 16) delete lastJob[ids[0]];
  onJob(j);
}
/** the POST that started a job answered: act on the newest news of it */
export function settle(j: Job, opts?: Dict) { trackTask(j, opts); const k = lastJob[j.id] || j; delete lastJob[j.id]; taskEvent(k); onJob(k); }

/** cancel a job this page started (the task center's Cancel). The answer is the job as it ended: an export whose file was already written when the
 *  cancel came ends done, with its file (the checks after it are skipped and say so). A Play is never cancelled: Stop leaves it (stopPlay). */
export function cancelTask(id: string) {
  const x = task(id);
  if (!x || !x.owned || x.status !== "running" || x.kind === "play") return;
  markCancelling(id, true);
  api("/api/jobs/" + encodeURIComponent(id) + "/cancel").then((j) => onJobEvent(j as Job), (e) => { markCancelling(id, false); if (e.code === "not_found") lost(id); else fail(e); });
}
/** a job the server no longer knows (it restarted): it ended without its outcome */
const lost = (id: string) => { const x = task(id); if (x && x.status === "running") onJobEvent({ id, kind: x.kind, status: "failed", progress: x.progress, error: { code: "job_lost", message: t("jobLost") } }); };

/** jobs a module waits on that the task list does not hold (an audition): their ids, asked for at each catch-up */
const waited: (() => string[])[] = [];
export const onWaiting = (f: () => string[]) => { waited.push(f); };

/** after the event stream (re)connects: the news of each job this page waits on, and the jobs other pages run, read once */
export function catchUp() {
  const asked = waiting(), extra = waited.flatMap((f) => f()); // the jobs waited on when the list was asked for: one started after it is not in the answer, and is not lost
  fetch("/api/jobs", { cache: "no-store" }).then((r) => r.json()).then((r: { ok: boolean; jobs: Job[] }) => {
    if (!r.ok) return;
    const known = new Map(r.jobs.map((j) => [j.id, j]));
    for (const id of asked) { const j = known.get(id); if (j) onJobEvent(j); else lost(id); }
    for (const id of extra) { const j = known.get(id); onJobEvent(j ?? { id, kind: "audition", status: "failed", progress: 0, error: { code: "job_lost", message: t("jobLost") } }); }
    for (const j of r.jobs) if (j.status === "running") taskEvent(j);
  }, () => { /* the server is away again: the next reconnect catches up */ });
}

// Play is one intent at a time: Play, Stop, a seek and a new revision under a Play being prepared each end the intent before it. What answers for an
// older intent (its POST, its job's events, its video) is dropped, so it never starts playing or moves the playhead. A quick Play's job is not cancelled
// from here: the page closes its stream, and the server stops the job once no page reads it (another page playing the same range keeps it).
let intent = 0, playStart = 0, playRev = -1, streaming = false; // streaming: the video reads the running job's stream

/** what Play plays: the in/out range when a mark is set (from the playhead when it is inside it, else from the in mark), else from the playhead to the
 *  end of the timeline's visible part (at least a second) */
function playRange(): { from: number; end: number } {
  const { a, b } = st.range;
  if (a === null && b === null) { const sc = $("scroll"); return { from: st.t, end: Math.min(total(), Math.max(st.t + 1, (sc.scrollLeft + sc.clientWidth - LABEL) / st.pps)) }; }
  const from = a ?? 0, end = Math.min(b ?? total(), total());
  return { from: st.t >= from - 1e-6 && st.t < end - 1e-6 ? st.t : from, end };
}

/** the Play button: start playing (playRange), or stop whatever plays, forwards or backwards */
export function togglePlay() {
  if (st.playing || st.play || st.reverse) { stopPlay(); return; }
  const { from, end } = playRange(), my = ++intent;
  if (from !== st.t) { st.t = from; moved(); }
  playStart = st.t; playRev = st.S ? st.S.revision : -1; st.play = { pct: null }; changed();
  api("/api/render", { play: true, quick: true, start: st.t, end }).then((j) => {
    if (my !== intent) return;
    st.playJob = j.id; settle(j as Job);
    if (st.playJob !== j.id) detach(j.id); // it ended at once (failed): not a task to keep
  }, (e) => { if (my !== intent) return; st.play = null; changed(); fail(e); });
}

/** end the Play intent: the video stops and lets go of its stream, the still frame comes back */
export function stopPlay() {
  intent++;
  if (st.reverse) { // stopped on the way: on a frame; at its floor (the start or the in mark): exactly there
    cancelAnimationFrame(revFrame); st.reverse = 0;
    const f = st.S ? st.S.timeline.settings.fps : 30;
    if (st.t !== revFloor) st.t = Math.round(st.t * f) / f;
    moved(); changed(); requestFrame();
  }
  st.rate = 1;
  if (!st.playing && !st.play && !st.playJob) return;
  if (st.playJob) detach(st.playJob); // left, not cancelled: the server stops it once no page reads it
  streaming = false; st.playJob = null; st.play = null; st.playing = false; st.starved = false;
  const v = $<HTMLVideoElement>("video");
  v.pause(); v.removeAttribute("src"); v.load(); // closes the stream
  changed(); requestFrame();
}

// J, K and L, as in an editing suite: L plays forwards and, pressed again while it plays, twice as fast (up to 4x, the video's own rate); J plays
// backwards, and faster the same way; K (or Play, or a seek) stops either. Backwards is the viewer's still picture walked back in time: the playhead
// runs at the speed's real time and the picture follows it as a drag does (frame.ts: one request in flight, then the newest time), so it shows as
// many frames as the server draws, with no sound. It stops at the in mark when it started after it, else at the start.
let revFrame = 0, revFloor = 0;
/** where J stops: the in mark when the playhead is on it or past it (on it, J has nowhere to go), else the start */
export const reverseFloor = () => (st.range.a !== null && st.t >= st.range.a - 1e-6 ? st.range.a : 0);
export function shuttle(dir: 1 | -1) {
  if (dir > 0) {
    if (st.reverse) stopPlay();
    if (st.playing || st.play) { st.rate = Math.min(4, st.rate * 2); const v = $<HTMLVideoElement>("video"); v.defaultPlaybackRate = v.playbackRate = st.rate; progressed(); return; }
    togglePlay(); return;
  }
  if (st.reverse) { st.reverse = Math.min(4, st.reverse * 2); progressed(); return; }
  stopPlay();
  const floor = reverseFloor();
  if (st.t <= floor + 1e-6) return;
  revFloor = floor;
  st.reverse = 1; changed();
  let last = performance.now();
  const tick = (now: number) => {
    if (!st.reverse) return;
    st.t = Math.max(floor, st.t - (Math.max(0, now - last) / 1000) * st.reverse); last = Math.max(last, now); // a frame's time can precede the press
    if (st.t <= floor) { st.t = floor; stopPlay(); return; }
    moved(); requestFrame(true);
    revFrame = requestAnimationFrame(tick);
  };
  revFrame = requestAnimationFrame(tick);
}

/** a new revision under a Play still being prepared: that Play would show the old one, so it starts again from where it was asked, at the new one.
 *  A Play already showing goes on with what it shows. */
export function playRevision(rev: number) {
  if (!st.play || rev === playRev) return;
  const at = playStart;
  stopPlay(); st.t = at; togglePlay();
}

/** the video could not play what it was given: the Play ends and says why */
export function videoFailed(v: HTMLVideoElement) {
  if (!st.play && !st.playing) return;
  const message = v.error?.message || "the video could not be played";
  stopPlay(); fail({ code: "play_failed", message });
}

/** the video's time, while it plays, is the playhead */
export function playedTo(t: number) { if (st.playing) { st.t = playStart + t; moved(); } }
/** the playing video ran out of what the render has written (waiting), or has frames again (playing): the viewer says so while it waits */
export function videoStarved(on: boolean) { if (st.playing && st.starved !== on) { st.starved = on; progressed(); } }
/** the video has its first picture: it replaces the still */
export function videoShown() { if (st.playJob !== null || st.play) { st.play = null; st.playing = true; changed(); } }

function startVideo(src: string) {
  const v = $<HTMLVideoElement>("video"), my = intent;
  // the playhead follows each picture the video presents (timeupdate comes about 4 times a second), until this intent ends
  const follow = () => { if (my !== intent) return; playedTo(v.currentTime); v.requestVideoFrameCallback(follow); };
  v.requestVideoFrameCallback(follow);
  v.src = src; v.defaultPlaybackRate = v.playbackRate = st.rate; // an L pressed while the Play was prepared
  v.play().catch((e) => { if (e.name !== "AbortError") fail(e); }); // a stop right after the start interrupts play()
}

/** run prepare (mattes, vision analyses, pending requests) as a server job; the viewer redraws when it is done. download: the models the person just agreed to fetch
 *  in the dialog (consent is for that click only: a retry asks again, and a model it did not name is refused by the server) */
export function startPrepare(download?: string[]): boolean {
  if (st.prep) { show("err", t("cmdOff", t("prepare"), t("offBusy"))); return false; }
  st.prep = "starting"; changed();
  api("/api/prepare", download ? { allow_download: download } : {}).then((j) => { st.prepJob = j.id; settle(j as Job); }, (e) => { st.prep = null; changed(); fail(e); });
  return true;
}

/** a portable copy of the project at the revision the page shows, into a new folder in renders/ (the server names it): a task of the task center */
export function startPackage() {
  if (!st.S) return;
  api("/api/package", { revision: st.S.revision }).then((j) => { settle(j as Job); show("ok", t("pkgStarted")); }, fail);
}

/** a render into renders/: the header's quick Render (draft or not, .mp4), or the export dialog's choice (format, codec, quality, range, subtitles) */
/** One export at a time from this page, whatever starts it (Render, the export dialog, the History's link, a task's Retry): one running refuses another and says so. */
export function startRender(opts: Dict = { draft: st.draft }): boolean {
  if (st.rendering) { show("err", t("cmdOff", t("exportBtn"), t("offBusy"))); return false; }
  st.rendering = true; st.out = { progress: 0 }; changed();
  api(OUT.handoff.includes(opts.format) ? "/api/handoff" : "/api/render", opts).then((j) => { st.renderJob = j.id; settle(j as Job, opts); }, (e) => { st.rendering = false; st.out = null; changed(); fail(e); });
  return true;
}

export function startSheet() {
  st.sheeting = true; changed();
  api("/api/sheet").then((r) => { st.out = { sheet: r.url, coverage: r }; }, fail).then(() => { st.sheeting = false; changed(); });
}

/** the job news another module owns (the Media tab's import, batch.ts): true when it took it */
const owners: ((j: Job) => boolean)[] = [];
export const onJobOf = (f: (j: Job) => boolean) => { owners.push(f); };

function onJob(j: Job) {
  if (owners.some((f) => f(j))) return;
  if (j.id === st.prepJob) {
    if (j.status === "running") { const first = st.prep === "starting"; st.prep = j; if (first) changed(); else progressed(); return; }
    st.prepJob = null; st.prep = null;
    // a missing model is downloaded only after a click in the dialog (st.consent): Cancel and Escape show the failure instead, and nothing retries by itself
    if (j.status === "cancelled") show("ok", t("taskCancelled", t("taskPrepare")));
    else if (j.status === "failed") { if (j.error!.code === "model_not_cached" && j.error!.models) st.consent = j.error!; else fail(j.error!); }
    else { st.needPrepare = false; show("ok", t("prepared") + droppedNote(j.result)); requestFrame(); }
    changed();
  } else if (j.id === st.playJob) {
    if (j.status === "running") {
      if (j.stream && !streaming) { streaming = true; startVideo(j.stream); } // a quick Play plays while it renders
      if (st.play) st.play = { pct: Math.round(j.progress * 100) };
      progressed(); return;
    } else if (j.status === "failed" || j.status === "cancelled") { const e = j.error!; stopPlay(); fail(e); }
    else {
      st.playJob = null;
      if (!streaming) startVideo(j.url!); // the stream, if there was one, reads on to the end
      streaming = false;
    }
    changed();
  } else if (j.id === st.renderJob) {
    if (j.status === "running") { const first = !st.out || st.out.progress === undefined; st.out = { progress: j.progress }; if (first) changed(); else progressed(); return; }
    else if (j.status === "failed" || j.status === "cancelled") { st.renderJob = null; st.rendering = false; st.out = null; if (j.status === "cancelled") show("ok", t("taskCancelled", t("taskExport"))); else fail(j.error!); }
    else {
      st.renderJob = null; st.rendering = false;
      st.out = { result: j.result!, url: j.url!, sheet: j.sheet_url };
    }
    changed();
  }
}
