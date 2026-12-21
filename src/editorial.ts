// Editorial checks of the cut from what is already measured: the moment catalog (moments.ts: per 0.25 s light, contrast, picture hash, sound events) and the
// transcript when one was made. Nothing is decoded or drawn here. Each finding says how sure it is (confidence 0..1, from how far the measure is past its
// threshold), the measure and its threshold (basis), what the measure cannot tell (limits) and the ops that would correct it (fix): a measurement to look at
// and decide on, never a verdict of taste.
import { legibility, MIN_CONTRAST, ratio } from "./compose.ts";
import { type Catalog, DUP_BITS, DUP_SHARE, hashShare, readCatalog, readWords } from "./catalog.ts";
import { kfValue } from "./anim.ts";
import { type Clip, clipDur, clipStart, linkedAudio, parseTime, type Timeline, type Track } from "./model.ts";

export interface EditorialFinding {
  type: string; t: number; end?: number; id?: string; message: string; hint: string; confidence: number;
  basis: Record<string, number | string>; limits: string; fix?: { ops: Record<string, unknown>[]; label: string };
}

/** thresholds, all of them listed in each finding's basis */
export const REPEAT_SHARE = DUP_SHARE, MIN_REPEAT_SAMPLES = 2, SAME_SOURCE_GAP = 0.5, MONOTONE_RUN = 6, MONOTONE_TOL = 0.08, LUMA_JUMP = 0.3, DARK = 0.08, UNREADABLE = 2, SPEECH_WORDS = 3, EVENT_CONF = 0.5;

const r2 = (x: number) => Math.round(x * 100) / 100, r3 = (x: number) => Math.round(x * 1000) / 1000, clamp = (x: number) => Math.min(1, Math.max(0, x));
const linear = (v: number) => ((v + 0.055) / 1.055) ** 2.4; // a grey sample (0..1, as stored) to relative luminance
const encode = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
/** the light of a sample after the clip's own exposure grade (stops) */
const graded = (l: number, c: Clip) => encode(Math.min(1, linear(l) * 2 ** Number(c.color?.exposure ?? 0)));

interface Shot { c: Clip; start: number; dur: number; from: number; to: number; cat: Catalog | null; path: string }
const visual = (tl: Timeline) => tl.tracks.filter((t) => !t.hidden && (t.kind ?? "video") !== "audio");

function shotOf(tl: Timeline, root: string, c: Clip, cats: Map<string, Catalog | null>): Shot {
  const a = tl.assets[c.asset], path = a?.path ?? "", sp = Number(c.speed ?? 1) || 1, from = parseTime(c.in ?? 0), dur = clipDur(c);
  if (path && !cats.has(path)) cats.set(path, a?.kind === "video" ? readCatalog(root, path) : null);
  return { c, start: clipStart(c), dur, from, to: from + dur * sp, cat: path ? cats.get(path) ?? null : null, path };
}
/** the sample indices of a catalog inside a source range */
const span = (cat: Catalog, from: number, to: number) => {
  const q0 = Math.max(0, Math.floor(from / cat.step + 1e-9)), q1 = Math.min(cat.samples.luma.length, Math.max(q0 + 1, Math.ceil(to / cat.step - 1e-9)));
  return Array.from({ length: Math.max(0, q1 - q0) }, (_, i) => q0 + i);
};
const hashes = (s: Shot) => (s.cat ? span(s.cat, s.from, s.to).filter((q) => s.cat!.samples.contrast[q] >= 0.03 && s.cat!.samples.luma[q] >= DARK).map((q) => s.cat!.samples.hash[q]) : []);

export function editorial(tl: Timeline, root: string, o: { beats: number[]; tol: number; signal?: AbortSignal }) {
  const out: EditorialFinding[] = [], cats = new Map<string, Catalog | null>();
  const main = visual(tl).find((t) => t.magnetic), tracks = visual(tl);
  const shots = (main?.clips ?? []).filter((c) => c.enabled !== false && c.type === "video").map((c) => shotOf(tl, root, c, cats));
  const all = (main?.clips ?? []).filter((c) => c.enabled !== false && c.type !== "gap");

  // repetitive shots: a later shot whose picture hashes mostly match an earlier one (the catalog's near-duplicate rule), unless it continues the same source
  const hs = shots.map(hashes);
  for (let j = 1; j < shots.length; j++) {
    o.signal?.throwIfAborted();
    if (hs[j].length < MIN_REPEAT_SAMPLES) continue;
    for (let i = 0; i < j; i++) {
      const A = shots[i], B = shots[j];
      if (hs[i].length < MIN_REPEAT_SAMPLES) continue;
      if (A.path === B.path && Math.max(A.from, B.from) - Math.min(A.to, B.to) <= SAME_SOURCE_GAP && B.from >= A.to - 1e-6 && B.from - A.to <= SAME_SOURCE_GAP) continue; // the next part of one take
      const share = hashShare(hs[j], hs[i]);
      if (share < REPEAT_SHARE) continue;
      out.push({ type: "repetitive_shot", t: r3(B.start), end: r3(B.start + B.dur), id: B.c.id, confidence: r2(clamp(0.5 + (share - REPEAT_SHARE) * 1.25)),
        message: `${B.c.id} (${B.start.toFixed(2)}s) shows the same picture as ${A.c.id} (${A.start.toFixed(2)}s): ${Math.round(share * 100)}% of its samples match`,
        hint: "replace it with another take or remove it (remove_clip)", basis: { match_share: r2(share), threshold: REPEAT_SHARE, hash_bits: DUP_BITS, samples: hs[j].length, earlier: A.c.id },
        limits: "compares a 64-bit picture fingerprint every 0.25 s: a repeat on purpose (a callback, a loop) is also found; a re-shot of the same scene from a new angle is not; black and flat samples are ignored",
        fix: { ops: [{ op: "remove_clip", id: B.c.id }], label: "remove_clip " + B.c.id } });
      break;
    }
  }

  // metronomic pacing: a run of cuts at one length, unless every cut sits on a known beat (then the rhythm is the music's)
  for (let i = 0; i + MONOTONE_RUN <= all.length;) {
    const d = all.slice(i).map(clipDur), med = [...d.slice(0, MONOTONE_RUN)].sort((a, b) => a - b)[MONOTONE_RUN >> 1];
    let n = 0;
    while (n < d.length && Math.abs(d[n] - med) <= med * MONOTONE_TOL) n++;
    if (n < MONOTONE_RUN) { i++; continue; }
    const run = all.slice(i, i + n), onBeat = o.beats.length >= 2 && run.slice(1).every((c) => o.beats.some((b) => Math.abs(b - clipStart(c)) <= o.tol));
    if (!onBeat) {
      const last = run[run.length - 1];
      out.push({ type: "pacing_monotone", t: r3(clipStart(run[0])), end: r3(clipStart(last) + clipDur(last)), id: run[0].id, confidence: r2(clamp(0.5 + (n - MONOTONE_RUN) * 0.1)),
        message: `${n} cuts in a row hold ${med.toFixed(2)}s (within ${MONOTONE_TOL * 100}%): the pace never changes`,
        hint: "vary the lengths: trim the weaker shots, hold the best one longer, or snap the cuts to a beat track (snap_to_beats)",
        basis: { run: n, length: r2(med), tolerance: MONOTONE_TOL, min_run: MONOTONE_RUN }, limits: "reads the cut lengths only: an even pace chosen on purpose is also found unless the cuts sit on known beats (markers named beat*, or music)" });
    }
    i += n;
  }

  // light continuity: the picture jumps in brightness across a cut inside one sequence
  for (let j = 1; j < shots.length; j++) {
    const A = shots[j - 1], B = shots[j];
    if (!A.cat || !B.cat || Math.abs(clipStart(B.c) - (A.start + A.dur)) > 0.05) continue;
    const qa = span(A.cat, Math.max(A.from, A.to - A.cat.step * 2), A.to), qb = span(B.cat, B.from, Math.min(B.to, B.from + B.cat.step * 2));
    if (!qa.length || !qb.length) continue;
    const la = qa.reduce((s, q) => s + graded(A.cat!.samples.luma[q], A.c), 0) / qa.length, lb = qb.reduce((s, q) => s + graded(B.cat!.samples.luma[q], B.c), 0) / qb.length, jump = Math.abs(la - lb);
    if (jump < LUMA_JUMP || Math.min(la, lb) < DARK) continue;
    const stops = Math.min(3, Math.max(-3, Math.log2(linear(la) / linear(lb)))), base = Number(B.c.color?.exposure ?? 0), exposure = Math.round(Math.min(3, Math.max(-3, base + stops)) * 10) / 10;
    out.push({ type: "continuity_light", t: r3(B.start), id: B.c.id, confidence: r2(Math.min(0.9, 0.4 + jump)),
      message: `the cut into ${B.c.id} jumps ${Math.round(la * 100)}% -> ${Math.round(lb * 100)}% mean light (${stops > 0 ? "+" : ""}${r2(stops)} stops)`,
      hint: "match the shots' exposure (update_clip color.exposure), or cut on a transition if the change is the point",
      basis: { before: r2(la), after: r2(lb), jump: r2(jump), threshold: LUMA_JUMP, stops: r2(stops) },
      limits: "compares the mean light of the last and first 0.5 s across the cut (grey picture, whole frame): colour cast, a change of scene on purpose or a flash are not told apart; the exposure is an estimate to look at",
      fix: { ops: [{ op: "update_clip", id: B.c.id, set: { color: { exposure } } }], label: `update_clip ${B.c.id} color.exposure ${exposure}` } });
  }

  // text that may not read: its fill against the picture's mean light under it (no box or outline of its own)
  for (const [ti, tr] of tracks.entries()) for (const c of tr.clips) {
    if (c.type !== "text" || c.enabled === false) continue;
    const leg = legibility(c);
    if (!("self" in leg) || leg.self) continue;
    const mid = clipStart(c) + clipDur(c) / 2;
    const under = tracks.slice(0, ti).flatMap((x) => x.clips).filter((u) => u.type === "video" && u.enabled !== false && clipStart(u) <= mid && clipStart(u) + clipDur(u) > mid).at(-1);
    if (!under) continue;
    const S = shotOf(tl, root, under, cats);
    if (!S.cat) continue;
    const q = span(S.cat, S.from + (mid - S.start) * (Number(under.speed ?? 1) || 1), S.from + (mid - S.start) * (Number(under.speed ?? 1) || 1) + S.cat.step)[0];
    if (q === undefined) continue;
    const y = linear(S.cat.samples.luma[q]), rt = ratio(leg.fill, y);
    if (rt >= UNREADABLE) continue;
    const box = leg.fill > 0.4 ? "#000000b3" : "#ffffffd9";
    out.push({ type: "text_unreadable", t: r3(clipStart(c)), end: r3(clipStart(c) + clipDur(c)), id: c.id, confidence: r2(clamp(0.4 + (UNREADABLE - rt) / 2 * 0.5)),
      message: `"${String(c.text).slice(0, 30)}" is about ${r2(rt)}:1 against the picture's mean light under it (reads well from ${MIN_CONTRAST}:1)`,
      hint: "give the text a box or outline (update_clip background), or move it (suggest_layout measures the box itself)",
      basis: { ratio: r2(rt), threshold: UNREADABLE, readable_from: MIN_CONTRAST, picture_light: r2(y), clip: under.id },
      limits: "the mean light of the whole picture at one sample, not the pixels under the box: suggest_layout measures those; a gradient or an image fill is not checked",
      fix: { ops: [{ op: "update_clip", id: c.id, set: { background: { color: box } } }], label: `update_clip ${c.id} background ${box}` } });
  }

  // original sound that carries something and is not heard: speech (transcript words) or detected sound events, judged moment by moment against what is heard at that moment of the
  // timeline: the video's own sound, the audio detached from it (detach_audio moves the sound onto an audio clip, so a muted video over it is not a loss), or a voice clip speaking over it
  const voiceTracks = tl.tracks.filter((t) => t.role === "voice" && !t.muted);
  const heard = (x: Clip, tr: Track, t: number): boolean => {
    if (x.enabled === false || x.muted === true || tr.muted || t < clipStart(x) - 1e-6 || t > clipStart(x) + clipDur(x) + 1e-6) return false;
    const kf = x.keyframes?.volume;
    return Number(x.volume ?? 1) * (kf?.length ? kfValue(kf, t - clipStart(x)) : 1) > 1e-3;
  };
  const unchecked: string[] = [];
  for (const tr of tracks) for (const c of tr.clips) {
    if (c.type !== "video" || c.enabled === false) continue;
    const gated = !!c.keyframes?.volume?.length;
    if (c.muted !== true && Number(c.volume ?? 1) !== 0 && !gated) continue;
    const S = shotOf(tl, root, c, cats), a = tl.assets[c.asset];
    if (!S.cat?.sound || a?.has_audio === false) continue;
    const sp = Number(c.speed ?? 1) || 1, carriers: [Clip, Track, number, number][] = [[c, tr, S.from, sp], ...linkedAudio(tl, c).map(([t, x]) => [x, t, parseTime(x.in ?? 0), Number(x.speed ?? 1) || 1] as [Clip, Track, number, number])];
    // is the source moment [s, e] heard: at its middle, by a carrier of this shot's sound, or under a voice clip that overlaps it
    const covered = (s: number, e: number) => {
      const mid = (s + e) / 2;
      if (carriers.some(([x, xt, xin, xsp]) => heard(x, xt, clipStart(x) + (mid - xin) / xsp))) return true;
      const t0 = S.start + (s - S.from) / sp, t1 = S.start + (e - S.from) / sp;
      return voiceTracks.some((vt) => vt.clips.some((v) => v.enabled !== false && v.muted !== true && clipStart(v) < t1 && clipStart(v) + clipDur(v) > t0 && heard(v, vt, Math.max(clipStart(v), t0))));
    };
    const all = readWords(root, S.path)?.words.filter((w) => w.start >= S.from && w.start < S.to) ?? null;
    if (all === null && !unchecked.includes(c.asset)) unchecked.push(c.asset);
    const words = all?.filter((w) => !covered(w.start, Math.max(w.end, w.start + 0.01))) ?? null;
    const events = S.cat.sound.rhythm ? [] : S.cat.sound.events.filter((e) => e.end > S.from && e.start < S.to && e.confidence >= EVENT_CONF && !covered(Math.max(e.start, S.from), Math.min(e.end, S.to)));
    const speech = (words?.length ?? 0) >= SPEECH_WORDS;
    if (!speech && !events.length) continue;
    out.push({ type: "original_sound_muted", t: r3(S.start), end: r3(S.start + S.dur), id: c.id, confidence: speech ? 0.9 : r2(Math.max(...events.map((e) => e.confidence)) * 0.8),
      message: `${c.id} ${c.muted === true || Number(c.volume ?? 1) === 0 ? "is muted" : "is gated silent"} but its own sound holds ${speech ? words!.length + " spoken words" : events.length + " sound event(s)"} that nothing heard at that moment plays (no detached audio, no voice clip)`,
      hint: "unmute it (update_clip muted=false), or keep only those moments (keep_sound); ignore if the picture is meant to play silent",
      basis: { words: words?.length ?? "unchecked", events: events.length, min_words: SPEECH_WORDS, min_event_confidence: EVENT_CONF },
      limits: "an event is a detected rise in level, not an identified sound; without a transcript speech is unchecked (index_moments words=true), never assumed absent; a moment counts as heard when the sound or a voice clip plays at its middle",
      ...(c.muted === true || Number(c.volume ?? 1) === 0 ? { fix: { ops: [{ op: "update_clip", id: c.id, set: { muted: false, ...(Number(c.volume ?? 1) === 0 && { volume: 1 }) } }], label: "update_clip " + c.id + " muted=false" } } : {}) });
  }
  return { findings: out, unchecked_speech: unchecked, indexed: [...cats.values()].filter(Boolean).length, unindexed: [...cats.entries()].filter(([, v]) => !v).map(([k]) => k).length };
}
