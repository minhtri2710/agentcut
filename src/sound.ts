// What a file's sound holds, from its measures (moments.ts scan): quiet, tonal (music or a held tone), noisy and mixed sections, short loud onsets
// (transients) and clipped samples. These are detections of level and spectrum, never of a source: a transient is not called a bark, a voice or a
// door. What it is comes from a person's label (annotate_moment) or a transcript; a sound with no transcript is "unchecked", never assumed free of speech.

/** the measured sound of a file's first audio stream (moments.ts scan): per 0.25 s the level (RMS and peak, dBFS), spectral centroid (Hz) and flatness
 *  (0 tonal .. 1 noise), the largest sample of any channel in the file's own format (dBFS: clipping); per 1/16 s the level (onsets); integrated loudness (LUFS) */
export interface Audio { rms: number[]; peak: number[]; centroid: number[]; flatness: number[]; native_peak: number[]; env: number[]; lufs: number | null }
export interface SoundEvent { start: number; end: number; peak_db: number; rise_db: number; confidence: number }
export interface Section { start: number; end: number; kind: "quiet" | "tonal" | "noise" | "mixed"; rms_db: number }
export interface Sound { lufs: number | null; floor_db: number; sections: Section[]; events: SoundEvent[]; clipped: { start: number; end: number; peak_db: number }[]; rhythm: { period: number; strength: number } | null }

/** Seconds per spectrum/level window and per onset sample, shared with the FFmpeg scan. */
export const STEP = 0.25, ENV = 1 / 16;
/** below this level (dBFS, per 0.25 s) a window is quiet */
export const QUIET_DB = -50;
/** spectral flatness: below TONAL the sound is tonal (music, a held tone), above NOISY broadband noise (wind, hiss) */
const TONAL = 0.08, NOISY = 0.55;
/** a transient: the level rises at least RISE_DB within RISE_S to at least ONSET_DB; it ends when it falls FALL_DB under its peak (at most MAX_EVENT s) */
const RISE_DB = 12, RISE_S = 0.5, ONSET_DB = -40, FALL_DB = 15, MAX_EVENT = 1.5;
/** a sample at or above this (dBFS, in the file's own format) is clipped */
const CLIP_DB = -0.1;
/** the autocorrelation of the onsets that counts as a steady pulse (a music bed measured 0.80; a puppy's barks 0.34) */
const PULSE = 0.5;
/** a section shorter than this joins its neighbour */
const MIN_SECTION = 0.5;

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pct = (xs: number[], p: number) => { if (!xs.length) return -120; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

/** The transients of a level envelope (dBFS per ENV s): a rise of RISE_DB over the lowest level of the RISE_S before it, from window i to window j, its loudest
 *  window top. fell: the level came down again (false: the file ends first). A sound that starts and stays is the start of a section, not a transient. */
export function transients(env: number[], floor: number) {
  const out: { i: number; j: number; top: number; rise: number; fell: boolean }[] = [], back = Math.max(1, Math.round(RISE_S / ENV));
  for (let i = 1; i < env.length; i++) {
    if (env[i] < ONSET_DB) continue;
    const before = Math.min(...env.slice(Math.max(0, i - back), i));
    if (env[i] - before < RISE_DB) continue;
    let j = i, top = env[i], fell = false;
    while (j + 1 < env.length && (j + 1 - i) * ENV < MAX_EVENT) {
      if (env[j + 1] > top) top = env[j + 1];
      if (env[j + 1] < top - FALL_DB || env[j + 1] < floor + 3) { fell = true; break; }
      j++;
    }
    // falls back only after MAX_EVENT, or the file ends first after that long
    if (!fell && (j + 1 < env.length || (j + 1 - i) * ENV >= MAX_EVENT - ENV)) { i = j; continue; }
    out.push({ i, j, top, rise: top - before, fell });
    i = j + 1;
  }
  return out;
}

/** A hit stands this far (dB) over the floor of what is measured: steady noise or a held tone does not. */
export const HIT_OVER_FLOOR_DB = RISE_DB;
export const RISE_WINDOWS = Math.round(RISE_S / ENV);

/** above this length (s) a file's hit is not looked for: a song has no one moment to place */
export const HIT_MAX = 60;

export function soundOf(a: Audio, duration: number): Sound {
  // Partial windows and decoder padding affect the tail only, never the clock of earlier samples.
  const step = STEP, de = ENV, end = duration || Infinity, env = a.env.slice(0, Math.ceil(end / de));
  const floor = pct(env, 0.2);
  // sections: each window by its level and flatness; runs shorter than MIN_SECTION take the kind of the longer neighbour
  const kindOf = (q: number): Section["kind"] => (a.rms[q] < QUIET_DB ? "quiet" : a.flatness[q] < TONAL ? "tonal" : a.flatness[q] > NOISY ? "noise" : "mixed");
  let runs: { k: Section["kind"]; a: number; b: number }[] = [];
  for (let q = 0; q < a.rms.length && q * step < end; q++) { const k = kindOf(q), l = runs.at(-1); if (l && l.k === k) l.b = q + 1; else runs.push({ k, a: q, b: q + 1 }); }
  for (let changed = true; changed && runs.length > 1;) {
    changed = false;
    const i = runs.findIndex((r) => Math.min(end, r.b * step) - r.a * step < MIN_SECTION);
    if (i < 0) break;
    const L = runs[i - 1], R = runs[i + 1], into = !L ? R : !R ? L : L.b - L.a >= R.b - R.a ? L : R;
    into.a = Math.min(into.a, runs[i].a); into.b = Math.max(into.b, runs[i].b);
    runs.splice(i, 1);
    runs = runs.reduce<typeof runs>((o, r) => { const l = o.at(-1); if (l && l.k === r.k) l.b = r.b; else o.push({ ...r }); return o; }, []);
    changed = true;
  }
  // a merged run is judged again as a whole (alternating clicks and silence are not "quiet"), and equal neighbours join
  const pmean = (xs: number[]) => (xs.length ? 10 * Math.log10(xs.reduce((s, d) => s + 10 ** (d / 10), 0) / xs.length) : -120);
  const med = (xs: number[]) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
  const judged: { k: Section["kind"]; a: number; b: number }[] = [];
  for (const r of runs) {
    const loud = Array.from({ length: r.b - r.a }, (_, i) => r.a + i).filter((q) => a.rms[q] >= QUIET_DB), fl = med(loud.map((q) => a.flatness[q]));
    // mostly quiet windows make a quiet section (a short sound inside it is an event, not its kind)
    const k: Section["kind"] = loud.length * 2 < r.b - r.a ? "quiet" : fl < TONAL ? "tonal" : fl > NOISY ? "noise" : "mixed", l = judged.at(-1);
    if (l && l.k === k) l.b = r.b; else judged.push({ k, a: r.a, b: r.b });
  }
  const sections = judged.map((r) => ({ start: r3(r.a * step), end: r3(Math.min(end, r.b * step)), kind: r.k, rms_db: r3(pmean(a.rms.slice(r.a, r.b))) }));
  const events: SoundEvent[] = [];
  for (const { i, j, top, rise } of transients(env, floor)) {
    const peak = Math.max(...a.peak.slice(Math.floor((i * de) / step), Math.floor((j * de) / step) + 1));
    events.push({ start: r3(i * de), end: r3(Math.min(end, (j + 1) * de)), peak_db: r3(Number.isFinite(peak) ? peak : top), rise_db: r3(rise), confidence: r3(Math.min(1, rise / (2 * RISE_DB))) });
  }
  const clipped: Sound["clipped"] = [];
  for (let q = 0; q < a.native_peak.length && q * step < end; q++) {
    if (a.native_peak[q] < CLIP_DB) continue;
    const l = clipped.at(-1), until = r3(Math.min(end, (q + 1) * step));
    if (l && Math.abs(l.end - q * step) < 1e-6) { l.end = until; l.peak_db = Math.max(l.peak_db, a.native_peak[q]); }
    else clipped.push({ start: r3(q * step), end: until, peak_db: a.native_peak[q] });
  }
  return { lufs: a.lufs, floor_db: r3(floor), sections, events, clipped, rhythm: rhythmOf(env, de) };
}

/** a steady pulse in the onsets: the autocorrelation of the level's rises (lag 0.3-1.5 s) over at least 4 s of sound, or null */
function rhythmOf(env: number[], de: number) {
  if (env.length * de < 4) return null;
  const d = env.map((v, i) => (i ? Math.max(0, v - env[i - 1]) : 0)), m = d.reduce((s, x) => s + x, 0) / d.length, x = d.map((v) => v - m);
  const e0 = x.reduce((s, v) => s + v * v, 0);
  if (e0 <= 1e-9) return null;
  let best = { lag: 0, ac: 0 };
  for (let lag = Math.max(2, Math.round(0.3 / de)); lag <= Math.round(1.5 / de); lag++) {
    let s = 0;
    for (let i = lag; i < x.length; i++) s += x[i] * x[i - lag];
    const ac = s / e0;
    if (ac > best.ac) best = { lag, ac };
  }
  return best.ac >= PULSE ? { period: r3(best.lag * de), strength: r3(best.ac) } : null;
}
