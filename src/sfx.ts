// Sound effects made on this machine (add_sound_effect): each kind is synthesized from noise and sines, 48 kHz 16-bit stereo, the same samples for the
// same arguments on every OS up to the last 16-bit step (Math.sin/exp differ by rounding between runtimes). `lead` is where the effect lands: the
// loudest point of a whoosh, the top of a riser's build-up (it dies away right after), the onset of a pop or a hit. The two channels add up to the mono signal with nothing out of phase.
import { EditError, parseTime } from "./model.ts";

export const SFX = {
  whoosh: { min: 0.2, max: 2, def: 0.6, peak_db: -6 },
  riser: { min: 0.5, max: 8, def: 2, peak_db: -6 },
  pop: { min: 0.05, max: 0.5, def: 0.12, peak_db: -6 },
  hit: { min: 0.2, max: 3, def: 1, peak_db: -3 },
} as const;
export type SfxKind = keyof typeof SFX;
export const SFX_KINDS = Object.keys(SFX) as SfxKind[];
export const SFX_VARIATIONS = 99, SFX_PITCH = 12;

const SR = 48000;
/** where a whoosh peaks, as a share of its length */
const WHOOSH_PEAK = 0.55;
/** seconds a riser takes to die away after its duration (the build-up): a sound that stops dead at full level is a cut-off one (audio_check) */
export const RISER_TAIL = 0.2;

/** seconds from the effect's start to the moment it lands */
export const sfxLead = (kind: SfxKind, duration: number) => (kind === "whoosh" ? Math.round(duration * WHOOSH_PEAK * SR) / SR : kind === "riser" ? duration : 0);
/** the longest duration (s) of `kind` whose lead fits before `at` */
export const sfxLongestBy = (kind: SfxKind, at: number) => (kind === "whoosh" ? at / WHOOSH_PEAK : kind === "riser" ? at : Infinity);

/** The request as the op, the CLI and the page's listen button take it: unknown or out-of-range values are refused, never clamped. */
export function sfxRequest(a: { kind?: unknown; duration?: unknown; variation?: unknown; pitch?: unknown }) {
  const kinds = SFX_KINDS.join(", ");
  if (a.kind === undefined) throw new EditError("a sound effect needs a kind", "missing_arg", `kind is one of ${kinds}`);
  const kind = a.kind as SfxKind;
  if (!SFX_KINDS.includes(kind)) throw new EditError(`unknown sound effect '${String(a.kind)}'`, "bad_value", `kind is one of ${kinds}`);
  const range = SFX[kind], duration = a.duration === undefined ? range.def : Math.round(parseTime(a.duration, "duration") * 1000) / 1000;
  if (!(duration >= range.min && duration <= range.max)) throw new EditError(`a ${kind} lasts ${range.min} to ${range.max} s, got ${duration}`, "bad_value", `leave duration out for ${range.def} s`);
  const variation = a.variation === undefined ? 1 : a.variation;
  if (typeof variation !== "number" || !Number.isInteger(variation) || variation < 1 || variation > SFX_VARIATIONS) throw new EditError(`variation must be a whole number 1 to ${SFX_VARIATIONS}, got ${JSON.stringify(variation)}`, "bad_value", "another number is another take of the same effect");
  const pitch = a.pitch === undefined ? 0 : a.pitch;
  if (typeof pitch !== "number" || !(pitch >= -SFX_PITCH && pitch <= SFX_PITCH)) throw new EditError(`pitch must be ${-SFX_PITCH} to ${SFX_PITCH} semitones, got ${JSON.stringify(pitch)}`, "bad_value", "0 is the plain sound; positive is higher and brighter");
  return { kind, duration, variation, pitch: Math.round(pitch * 100) / 100 };
}

/** mulberry32: integers only, so every runtime draws the same numbers */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** a state-variable band-pass whose centre may move every sample */
function bandpass(q: number) {
  let low = 0, band = 0;
  return (x: number, hz: number) => {
    const f = 2 * Math.sin((Math.PI * Math.min(hz, SR / 6)) / SR);
    low += f * band;
    band += f * (x - low - band / q);
    return band / q;
  };
}

/** noise through a moving band-pass, brought back to an even loudness, so that the envelope alone says how loud it is */
function evenNoise(n: number, rnd: () => number, hz: (i: number) => number, q: number) {
  const f = bandpass(q), y = new Float64Array(n), power = new Float64Array(n + 1), half = SR / 100;
  for (let i = 0; i < n; i++) { y[i] = f(rnd() * 2 - 1, hz(i)); power[i + 1] = power[i] + y[i] * y[i]; }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half), b = Math.min(n, i + half);
    y[i] /= Math.sqrt((power[b] - power[a]) / (b - a)) + 1e-9;
  }
  return y;
}

/** 0 at both ends: a raised-cosine rise over `head` samples and fall over `tail` samples */
function ends(n: number, head: number, tail: number) {
  return (i: number) => {
    const a = i < head ? i / head : 1, b = n - 1 - i < tail ? (n - 1 - i) / tail : 1;
    return (0.5 - 0.5 * Math.cos(Math.PI * a)) * (0.5 - 0.5 * Math.cos(Math.PI * b));
  };
}

/** mid: what a phone speaker plays. side: width, added to the left and taken from the right. pan(i): -1 left .. 1 right, both gains in phase */
interface Voice { mid: Float64Array; side?: Float64Array; pan?: (i: number) => number }

function whoosh(n: number, rnd: () => number, ratio: number, lead: number): Voice {
  const top = (2600 + 1200 * rnd()) * ratio, from = (250 + 150 * rnd()) * ratio, to = (500 + 300 * rnd()) * ratio;
  const peak = Math.round(lead * SR);
  const hz = (i: number) => (i < peak ? from * (top / from) ** (i / peak) : top * (to / top) ** ((i - peak) / (n - peak)));
  // a cusp at the peak: the one loudest moment a listener (and a cut) can lock to
  const env = (i: number) => Math.exp((i < peak ? (i - peak) / 0.2 : (peak - i) / 0.14) / n);
  const edge = ends(n, Math.round(0.08 * n), Math.round(0.2 * n));
  const shape = (x: Float64Array) => x.map((v, i) => Math.tanh(1.2 * v) * env(i) * edge(i));
  const dir = rnd() < 0.5 ? -1 : 1;
  return { mid: shape(evenNoise(n, rnd, hz, 1.6)), side: shape(evenNoise(n, rnd, hz, 1.6)).map((v) => 0.3 * v), pan: (i) => dir * (i / n - 0.5) };
}

function riser(n: number, rnd: () => number, ratio: number, lead: number): Voice {
  const top = Math.round(lead * SR), from = (160 + 80 * rnd()) * ratio, octaves = 2.6 + 0.6 * rnd();
  const rise = (i: number) => Math.min(1, i / top), hz = (i: number) => from * 2 ** (octaves * rise(i));
  const noise = evenNoise(n, rnd, (i) => 4 * hz(i), 2), width = evenNoise(n, rnd, (i) => 5 * hz(i), 2);
  // a last swell over 30 ms, so that the end stands out however long the build-up is
  const env = (i: number) => (i < top ? Math.exp((i - top) / (0.22 * top)) * (1 + 0.8 * Math.max(0, 1 - (top - i) / (0.03 * SR)) ** 2) : 1.8 * Math.exp((top - i) / (0.035 * SR)));
  const edge = ends(n, Math.min(Math.round(0.05 * top), SR / 20), Math.round(0.006 * SR));
  let a = 0, b = 0;
  const mid = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    a += (2 * Math.PI * hz(i)) / SR;
    b += (2 * Math.PI * hz(i) * 1.505) / SR;
    // saturated, so the samples reach the envelope all the time and its top, at the end, is the loudest moment
    mid[i] = Math.tanh(2.5 * (0.55 * Math.sin(a) + 0.25 * Math.sin(b) + 0.35 * Math.tanh(noise[i]) * rise(i))) * env(i) * edge(i);
  }
  return { mid, side: width.map((v, i) => 0.12 * Math.tanh(v) * rise(i) * env(i) * edge(i)) };
}

function pop(n: number, rnd: () => number, ratio: number): Voice {
  const high = (850 + 350 * rnd()) * ratio, low = high * (0.35 + 0.1 * rnd());
  const edge = ends(n, Math.round(0.001 * SR), Math.round(0.2 * n));
  let phase = 0;
  const mid = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    phase += (2 * Math.PI * (low + (high - low) * Math.exp(-i / (0.012 * SR)))) / SR;
    mid[i] = Math.sin(phase) * Math.exp(-i / (0.18 * n)) * edge(i);
  }
  return { mid };
}

function hit(n: number, rnd: () => number, ratio: number): Voice {
  const low = (42 + 12 * rnd()) * ratio, high = low * (2.2 + 0.6 * rnd());
  const edge = ends(n, Math.round(0.001 * SR), Math.round(0.25 * n));
  const click = bandpass(0.7), air = bandpass(0.7), mid = new Float64Array(n), side = new Float64Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    phase += (2 * Math.PI * (low + (high - low) * Math.exp(-i / (0.05 * SR)))) / SR;
    const knock = Math.exp(-i / (0.004 * SR)), tail = Math.exp(-i / (0.12 * n));
    mid[i] = (0.7 * Math.cos(phase) * Math.exp(-i / (0.22 * n)) + 1.4 * click(rnd() * 2 - 1, 1800 * ratio) * knock + 0.12 * air(rnd() * 2 - 1, 500 * ratio) * tail) * edge(i);
    side[i] = 0.08 * air(rnd() * 2 - 1, 700 * ratio) * tail * edge(i);
  }
  return { mid, side };
}

const VOICES: Record<SfxKind, (n: number, rnd: () => number, ratio: number, lead: number) => Voice> = { whoosh, riser, pop, hit };

/** The effect as a WAV file. duration (s) within SFX[kind], variation 1..SFX_VARIATIONS, pitch in semitones: the caller checks them. */
export function sfxWav(kind: SfxKind, duration: number, variation: number, pitch: number): Uint8Array {
  const n = Math.round((duration + (kind === "riser" ? RISER_TAIL : 0)) * SR);
  const rnd = random((SFX_KINDS.indexOf(kind) + 1) * 1000 + variation);
  const { mid, side, pan } = VOICES[kind](n, rnd, 2 ** (pitch / 12), sfxLead(kind, duration));
  // no DC: a 20 Hz high-pass, after which the last samples are faded to zero again
  const clean = (x: Float64Array) => {
    const r = 1 - (2 * Math.PI * 20) / SR, out = new Float64Array(n), edge = ends(n, 1, Math.round(0.002 * SR));
    for (let i = 0, last = 0, prev = 0; i < n; i++) { prev = x[i] - last + r * prev; last = x[i]; out[i] = prev * edge(i); }
    return out;
  };
  const m = clean(mid), s = side && clean(side), left = new Float64Array(n), right = new Float64Array(n);
  let top = 0;
  for (let i = 0; i < n; i++) {
    const turn = ((1 + 0.6 * (pan?.(i) ?? 0)) * Math.PI) / 4, width = s?.[i] ?? 0;
    left[i] = m[i] * Math.SQRT2 * Math.cos(turn) + width;
    right[i] = m[i] * Math.SQRT2 * Math.sin(turn) - width;
    top = Math.max(top, Math.abs(left[i]), Math.abs(right[i]));
  }
  const gain = (10 ** (SFX[kind].peak_db / 20) * 32767) / top;
  const wav = new Uint8Array(44 + 4 * n), v = new DataView(wav.buffer);
  const text = (at: number, t: string) => { for (let i = 0; i < t.length; i++) wav[at + i] = t.charCodeAt(i); };
  text(0, "RIFF"); v.setUint32(4, 36 + 4 * n, true); text(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, SR, true); v.setUint32(28, 4 * SR, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  text(36, "data"); v.setUint32(40, 4 * n, true);
  for (let i = 0; i < n; i++) { v.setInt16(44 + 4 * i, Math.round(left[i] * gain), true); v.setInt16(46 + 4 * i, Math.round(right[i] * gain), true); }
  return wav;
}
