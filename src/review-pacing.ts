import { captionWords, type CWord } from "./captions.ts";
import type { Finding } from "./inspect.ts";
import { clipDur, clipEnd, clipStart, linkedAudio, parseTime, type Timeline, wordsOnTimeline } from "./model.ts";
import { latestTranscript } from "./transcript-cache.ts";

const WINDOW = 5, PAUSE = 1.2, SLOW = 100;
const r3 = (x: number) => +x.toFixed(3);
interface PaceWindow { t: number; end: number; wpm: number }

function pacing(words: CWord[], id: string, cuttable: boolean, findings: Finding[]): PaceWindow[] {
  const ws = words.filter((w) => w.end > w.start && /[\p{L}\p{N}]/u.test(w.text)).sort((a, b) => a.start - b.start);
  if (ws.length < 2) return [];
  const start = ws[0].start, end = ws.reduce((e, w) => Math.max(e, w.end), start);
  const windows: PaceWindow[] = [];
  for (let t = start, i = 0; t + 2.5 <= end; t += WINDOW) {
    const b = Math.min(t + WINDOW, end);
    const first = i;
    while (i < ws.length && ws[i].start < b) i++;
    const wpm = Math.round((i - first) * 60 / (b - t));
    windows.push({ t: r3(t), end: r3(b), wpm });
    if (i > first && wpm < SLOW) findings.push({ type: "slow_stretch", id, t: r3(t), end: r3(b), wpm,
      message: `${id} averages ${wpm} words/min here`, hint: "listen to the stretch; tighten only if the delivery calls for it" });
  }
  let e = ws[0].end;
  for (let i = 1; i < ws.length; i++) {
    const w = ws[i];
    if (w.start - e >= PAUSE) findings.push({ type: "long_pause", id, t: r3(e), end: r3(w.start),
      message: `${id} has a ${(w.start - e).toFixed(1)}s pause between spoken words`,
      hint: cuttable ? "listen before shortening; preserve intentional pauses and recheck caption sync" : "listen before shortening; preserve intentional pauses",
      ...(cuttable && w.start - e > PAUSE + 0.3 && { fix: { op: "remove_range", id, start: r3(e + 0.15), end: r3(w.start - 0.15) } }) });
    e = Math.max(e, w.end);
  }
  return windows;
}

export function reviewPacing(tl: Timeline, root: string, findings: Finding[]) {
  const covered: [number, number][] = [], cache = new Map<string, CWord[] | undefined>();
  const reports: { clip_id: string; source: "transcript" | "captions"; windows: PaceWindow[] }[] = [];
  for (const tr of tl.tracks) for (const c of tr.clips) {
    if (tr.muted || c.enabled === false || c.muted || Number(c.volume ?? 1) <= 0 || tr.role === "music" ||
      !["audio", "video"].includes(c.type) || c.reverse || c.freeze || c.loop || c.keyframes?.speed || linkedAudio(tl, c).length) continue;
    const asset = tl.assets[c.asset];
    if (!asset || asset.kind !== "audio" && !asset.has_audio || asset.format === "concat") continue;
    if (!cache.has(asset.path)) cache.set(asset.path, latestTranscript(root, asset.path)?.words);
    const words = cache.get(asset.path);
    if (!words?.length) continue;
    const speed = Number(c.speed ?? 1), cin = parseTime(c.in ?? 0), start = clipStart(c);
    const mapped = wordsOnTimeline(words, [[cin, cin + clipDur(c) * speed, start, speed]]);
    if (mapped.length < 2) continue;
    const windows = pacing(mapped, c.id, true, findings);
    reports.push({ clip_id: c.id, source: "transcript", windows });
    covered.push([start, clipEnd(c)]);
  }
  covered.sort((a, b) => a[0] - b[0]);
  for (const tr of tl.tracks) if (!tr.hidden) for (const c of tr.clips) {
    if (c.type !== "captions" || c.enabled === false) continue;
    const s = clipStart(c), d = clipDur(c);
    const cut: [number, number][] = [];
    let start = s;
    for (const [a, b] of covered) {
      if (a >= s + d) break;
      if (b <= start) continue;
      if (a > start) cut.push([start - s, a - s]);
      start = b;
    }
    if (start < s + d) cut.push([start - s, d]);
    if (!cut.length) continue;
    const words = captionWords(c), windows: PaceWindow[] = [];
    let checked = false;
    for (const [a, b] of cut) {
      const mapped = words.filter((w) => w.start < b && w.end > a)
        .map((w) => ({ ...w, start: s + Math.max(a, w.start), end: s + Math.min(b, w.end) }));
      if (mapped.length < 2) continue;
      checked = true;
      windows.push(...pacing(mapped, c.id, false, findings));
    }
    if (checked) reports.push({ clip_id: c.id, source: "captions", windows });
  }
  return reports;
}
