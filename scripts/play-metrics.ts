// Pure summaries of what scripts/profile-ui.ts records while a Play plays (no browser, no files, no processes), so each can be checked alone.
// Times are milliseconds on the page's clock unless named in seconds.

/** nearest rank over the finite samples */
export const pct = (xs: number[], q: number) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? +s[Math.max(0, Math.ceil(q * s.length) - 1)].toFixed(1) : null; };
/** missing = samples that never arrived */
export const stat = (xs: number[]) => ({ n: xs.filter(Number.isFinite).length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), max: pct(xs, 1), missing: xs.filter((x) => !Number.isFinite(x)).length });

/** a presented picture (requestVideoFrameCallback): when the callback ran, the picture's media time (s), the compositor's presented count, when it was
 *  shown, and the playback rate then (L doubles it) */
export type Frame = [now: number, mediaTime: number, presented: number, expected: number, rate: number];
/** a waiting event: when, at which media time (s) */
export type Wait = [at: number, currentTime: number];
/** a 250 ms sample: when, media time (s), seconds buffered past it, readyState, dropped and total frames (getVideoPlaybackQuality) */
export type Buf = [at: number, currentTime: number, headroom: number, readyState: number, dropped: number, total: number];
/** one src the video was given (loadstart) until it was taken away (emptied) or replaced; the arrays are capped and the cut counted. luma: each frame's
 *  mean luma 0-255 (-1 unreadable), only on the A/V fixture; clicks: each sound onset the page's audio tap sent out (page time at the output, media time,
 *  output and base latency in s), only on the A/V fixture */
export type Session = { t0: number; src: string; frames: Frame[]; framesCut: number; waits: Wait[]; waitsCut: number; buf: Buf[]; bufCut: number; ended: number | null; stopped: number | null; error: string | null; luma: number[];
  clicks: [at: number, currentTime: number, outputLatency: number, baseLatency: number][] };

/** What one Play did after its first picture. Stall: the waitings after the first picture that the same next picture ends, as one, from the first of
 *  them to that picture; with no picture after it, to the video's end (resolvedBy "ended") or to the Stop ("stop", the only unresolved kind).
 *  hiddenGaps: gaps over 100 ms between two pictures with no waiting inside (a starved decoder or a busy page the element never reported).
 *  mediaSkips: pictures the media time stepped over beyond what the compositor's count accounts for (decoded but never shown); a step of more than a
 *  second (or backwards) is a jump, not skips. callbackMisses: pictures shown without a callback (the page was busy). lagMs: wall time between the first and
 *  last picture not covered by media time at each step's rate, stalls included (a stall's own time overlaps a frame's normal interval, so it is not
 *  subtracted). Rates: each picture's own (L doubles it); at rate r a step of r media frames per shown picture is on time, only beyond it is a skip. */
export function playSummary(s: Session, fps: number) {
  const f = s.frames, end = s.ended ?? s.stopped;
  if (!f.length) return { presented: false as const, src: s.src, error: s.error, waits: s.waits.length };
  const first = f[0][0], last = f[f.length - 1];
  const gaps = f.slice(1).map((x, i) => x[0] - f[i][0]);
  let mediaSkips = 0, callbackMisses = 0, jumps = 0, mediaWallMs = 0;
  for (let i = 1; i < f.length; i++) {
    const rate = f[i][4] || 1, dm = f[i][1] - f[i - 1][1], shown = Math.max(1, f[i][2] - f[i - 1][2]), stepped = Math.round((dm * fps) / rate);
    callbackMisses += shown - 1;
    if (stepped < 0 || dm * fps > fps * rate) { jumps++; continue; }
    mediaWallMs += (dm * 1000) / rate;
    mediaSkips += Math.max(0, stepped - shown);
  }
  const stalls: { at: number; mediaTime: number; waits: number; ms: number; resolvedBy: "frame" | "ended" | "stop" | "open" }[] = [];
  let open = -1; // the index of the first picture after the last stall's waiting: a waiting before it belongs to that stall
  for (const w of s.waits.filter((x) => x[0] >= first)) {
    const k = f.findIndex((x) => x[0] > w[0]);
    if (k >= 0 && k === open || k < 0 && open === f.length) { stalls[stalls.length - 1].waits++; continue; }
    open = k < 0 ? f.length : k;
    const by = k >= 0 ? "frame" : s.ended !== null && s.ended >= w[0] ? "ended" : end !== null ? "stop" : "open";
    const until = k >= 0 ? f[k][0] : by === "ended" ? s.ended! : by === "stop" ? end! : NaN;
    stalls.push({ at: +w[0].toFixed(1), mediaTime: +w[1].toFixed(3), waits: 1, ms: +(until - w[0]).toFixed(1), resolvedBy: by });
  }
  const hiddenGaps = gaps.filter((g, i) => g > 100 && !s.waits.some((w) => w[0] > f[i][0] && w[0] < f[i + 1][0])).length;
  const stalledMs = stalls.reduce((n, x) => n + (Number.isFinite(x.ms) ? x.ms : 0), 0);
  const wall = last[0] - first, media = last[1] - f[0][1];
  const after = s.buf.filter((b) => b[0] >= first && b[3] > 0), q0 = after[0], q1 = after[after.length - 1];
  const head = after.map((b) => b[2]);
  return {
    presented: true as const, src: s.src, error: s.error, ended: s.ended !== null,
    firstPictureAfterLoadMs: +(first - s.t0).toFixed(1), pictures: f.length, wallMs: Math.round(wall), mediaS: +media.toFixed(3), lagMs: Math.round(wall - mediaWallMs),
    presentationGap: stat(gaps), gapsOver50: gaps.filter((g) => g > 50).length, gapsOver100: gaps.filter((g) => g > 100).length, hiddenGaps,
    mediaSkips, callbackMisses, jumps,
    dropped: q0 && q1 ? q1[4] - q0[4] : null, decoded: q0 && q1 ? q1[5] - q0[5] : null,
    startupWaits: s.waits.filter((w) => w[0] < first).length,
    stalls: { count: stalls.length, totalMs: Math.round(stalledMs), longestMs: stalls.length ? Math.max(...stalls.map((x) => (Number.isFinite(x.ms) ? x.ms : 0))) : 0, unresolved: stalls.filter((x) => x.resolvedBy === "stop" || x.resolvedBy === "open").length, each: stalls.slice(0, 50) },
    headroomS: { ...stat(head.map((h) => h * 1000)), min: head.length ? +(Math.min(...head)).toFixed(3) : null, under500ms: head.filter((h) => h < 0.5).length },
    truncated: s.framesCut + s.waitsCut + s.bufCut > 0 ? { frames: s.framesCut, waits: s.waitsCut, buf: s.bufCut } : undefined,
  };
}

type Summary = ReturnType<typeof playSummary>;
/** many Plays' summaries in one: per-Play distributions, and totals of what should be zero */
export function sustainedOf(xs: Summary[]) {
  const p = xs.filter((x): x is Extract<Summary, { presented: true }> => x.presented);
  return {
    plays: xs.length, presented: p.length, errors: xs.filter((x) => x.error).map((x) => x.error),
    stallsPerPlay: stat(p.map((x) => x.stalls.count)), stalledMs: stat(p.map((x) => x.stalls.totalMs)), longestStallMs: stat(p.map((x) => x.stalls.longestMs)),
    unresolvedStalls: p.reduce((n, x) => n + x.stalls.unresolved, 0), startupWaits: p.reduce((n, x) => n + x.startupWaits, 0),
    presentationGapP95: stat(p.map((x) => x.presentationGap.p95 ?? NaN)), gapsOver50: p.reduce((n, x) => n + x.gapsOver50, 0), gapsOver100: p.reduce((n, x) => n + x.gapsOver100, 0),
    hiddenGaps: p.reduce((n, x) => n + x.hiddenGaps, 0), jumps: p.reduce((n, x) => n + x.jumps, 0), mediaSkips: p.reduce((n, x) => n + x.mediaSkips, 0), callbackMisses: p.reduce((n, x) => n + x.callbackMisses, 0), dropped: p.reduce((n, x) => n + (x.dropped ?? 0), 0),
    lagMs: stat(p.map((x) => x.lagMs)), headroomMinS: p.some((x) => x.headroomS.min !== null) ? Math.min(...p.map((x) => x.headroomS.min ?? Infinity)) : null,
    playedS: +p.reduce((n, x) => n + x.mediaS, 0).toFixed(1), truncated: p.filter((x) => x.truncated).length,
  };
}

/** each a with the nearest b within maxApart: the offsets b - a; a's and b's that found no partner */
export function pairNearest(a: number[], b: number[], maxApart: number) {
  const used = new Set<number>(), offsets: number[] = [];
  for (const x of a) {
    let k = -1;
    for (let i = 0; i < b.length; i++) if (!used.has(i) && Number.isFinite(b[i]) && Math.abs(b[i] - x) <= maxApart && (k < 0 || Math.abs(b[i] - x) < Math.abs(b[k] - x))) k = i;
    if (k >= 0) { used.add(k); offsets.push(b[k] - x); }
  }
  return { pairs: offsets.length, offset: stat(offsets), worstAbs: offsets.length ? +Math.max(...offsets.map(Math.abs)).toFixed(1) : null, unpairedA: a.length - offsets.length, unpairedB: b.filter(Number.isFinite).length - offsets.length };
}

/** rising edges of ffmpeg's signalstats luma (metadata=print, on the log): the pts_time (s) of each picture whose YAVG first crosses above the threshold */
export function parseFlashes(log: string, threshold = 200): number[] {
  const out: number[] = [];
  let t: number | null = null, lit = false;
  for (const line of log.split("\n")) {
    const p = /pts_time:(-?[\d.]+)/.exec(line);
    if (p) { t = +p[1]; continue; }
    const y = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(line);
    if (y && t !== null) { const on = +y[1] >= threshold; if (on && !lit) out.push(t); lit = on; t = null; }
  }
  return out;
}

/** the onsets (s) silencedetect reports: each silence_end */
export const parseSilenceEnds = (log: string): number[] => [...log.matchAll(/silence_end: (-?[\d.]+)/g)].map((m) => +m[1]);

/** each time's distance (s) to the nearest k * period + phase */
export const scheduleError = (times: number[], period: number, phase: number): number[] => times.map((t) => { const k = Math.round((t - phase) / period); return t - (k * period + phase); });
