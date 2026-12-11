import { Button } from "@astryxdesign/core/Button";
import { clock } from "./view.ts";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Maximize, Pause, Play, Sparkles, StepBack, StepForward } from "lucide-react";
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { fail } from "./messages.ts";
import { settle, startPrepare } from "./jobs.ts";
import { requestFrame } from "./frame.ts";
import { ico } from "./kit.tsx";
import { $, changed, LABEL, st, total } from "./state.ts";
import { prepareText } from "./text.ts";
import type { Job } from "./types.ts";
import { useZoomEditor } from "./zoom.tsx";

let playStart = 0;

export function seek(x: number, dragging = false) { stopPlay(); st.t = Math.max(0, Math.min(total(), x)); changed(); requestFrame(dragging); }

export function stopPlay() {
  if (!st.playing) return;
  $<HTMLVideoElement>("video").pause(); st.playing = false; changed(); requestFrame();
}

/** play = draft-render [playhead, end of the visible range] once per revision, then play it in <video> */
function play() {
  if (st.playing) { stopPlay(); return; }
  if (st.play) return;
  const sc = $("scroll"), end = Math.min(total(), Math.max(st.t + 1, (sc.scrollLeft + sc.clientWidth - LABEL) / st.pps));
  playStart = st.t; st.play = { pct: null }; changed();
  api("/api/render", { play: true, quick: true, start: st.t, end }).then((j) => { st.playJob = j.id; settle(j as Job); }, (e) => { st.play = null; changed(); fail(e); });
}

const playLabel = () => (st.playing ? t("stop") : !st.play ? t("play") : st.play.pct === null ? t("preparing") : t("preparingPct", st.play.pct));
const prepLabel = () => (st.prep === "starting" ? t("preparing") : st.prep ? prepareText(st.prep) : t("prepare"));
const step = (n: number) => { if (st.S) seek(st.t + n / st.S.timeline.settings.fps); };
const fullScreen = () => { const s = $("stage"); if (document.fullscreenElement) document.exitFullscreen(); else s.requestFullscreen?.().catch(() => {}); };

export function Viewer() {
  const set = st.S?.timeline.settings, empty = !!st.S && !(total() > 0), fps = set ? set.fps : 30;
  const zoom = useZoomEditor(stopPlay);
  return (
    <section id="viewer">
      <div className="vhead"><span>{t("player")}</span><span className="grow" /><span className="mono">{set ? set.width + "×" + set.height + " · " + set.fps + " fps" : ""}</span></div>
      <div id="stage">
        <img id="frame" className="none" alt="preview" style={{ display: st.playing || zoom.overlay ? "none" : "", aspectRatio: set ? set.width + "/" + set.height : "" }} />
        <video id="video" controls style={{ display: st.playing ? "" : "none" }}
          onTimeUpdate={(e) => { st.t = playStart + e.currentTarget.currentTime; changed(); }} onEnded={stopPlay} />
        {empty && <div className="vempty"><b>{t("emptyTitle")}</b><span>{t("emptyHint")}</span></div>}
        {zoom.overlay}
        <div className="mut" id="vstat"></div>
      </div>
      {zoom.controls}
      <div id="vbar">
        <span className="vtime mono" aria-hidden="true"><b>{clock(st.t, fps)}</b><span className="mut"> / {clock(total(), fps)}</span></span>
        <span className="vctl">
          <IconButton size="sm" variant="ghost" label={t("prevFrame")} tooltip={t("prevFrame")} icon={ico(StepBack)} isDisabled={empty} onClick={() => step(-1)} />
          <Button id="play" size="sm" variant={st.playing ? "secondary" : "primary"} icon={ico(st.playing ? Pause : Play)} label={playLabel()} isDisabled={empty || !!zoom.overlay} onClick={play} />
          <IconButton size="sm" variant="ghost" label={t("nextFrame")} tooltip={t("nextFrame")} icon={ico(StepForward)} isDisabled={empty} onClick={() => step(1)} />
        </span>
        <span className="vright">
          <Button id="prepare" size="sm" icon={ico(Sparkles)} label={prepLabel()} style={{ display: st.needPrepare || st.prep ? "" : "none" }} isDisabled={!!st.prep} onClick={() => startPrepare(false)} />
          <span id="time" className="mono mut">{st.t.toFixed(2) + " s"}</span>
          <IconButton size="sm" variant="ghost" label={t("fullScreen")} tooltip={t("fullScreen")} icon={ico(Maximize)} onClick={fullScreen} />
        </span>
      </div>
    </section>
  );
}
