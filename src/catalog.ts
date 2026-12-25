// Reading what the moment catalog measured (moments.ts writes it): the catalog of a file as it is now, its transcript words, the picture fingerprints and the
// quality of a stretch. A leaf module (no editing, rendering or cache imports), so an op and review can read a catalog without the indexer.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { catalogName, transcriptName } from "./preview-names.ts";
import type { Audio, Sound } from "./sound.ts";
import * as V from "./vision.ts";

const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** near-duplicate: at most this many of the 64 hash bits of a sample differ, for at least DUP_SHARE of a shot's samples */
export const DUP_BITS = 5, DUP_SHARE = 0.6;

export interface Samples { luma: number[]; contrast: number[]; sharp: number[]; motion: number[]; hash: string[] }
export interface Piece { start: number; end: number; shot: number; thumb_t: number; boundary: number; luma: number; contrast: number; sharp: number; motion: number;
  rms: number | null; peak: number | null; hash: string; face?: { share: number; score: number | null } }
export interface Catalog { version: number; source: string; kind: string; duration: number; step: number; size: [number, number]; decoder: string; made: number; seconds: number;
  samples: Samples; audio: Audio | null; sound: Sound | null; cuts: [number, number][]; pieces: Piece[]; faces: string | null }

const pop = (x: number) => { x >>>= 0; let n = 0; while (x) { x &= x - 1; n++; } return n; };
export const words2 = (h: string): [number, number] => [parseInt(h.slice(0, 8), 16), parseInt(h.slice(8, 16), 16)];
/** the share of the sample hashes in `a` that have a near-identical one in `b` (at most DUP_BITS of 64 bits differ): what makes a shot a near-duplicate of another */
export function hashShare(a: string[], b: string[]): number { return nearShare(a.map(words2), b.map(words2)); }
export function nearShare(h: [number, number][], o: [number, number][]): number {
  let near = 0;
  for (const [a, b] of h) if (o.some(([c, d]) => pop(a ^ c) + pop(b ^ d) <= DUP_BITS)) near++;
  return h.length ? near / h.length : 0;
}

export const catalogFile = (root: string, abs: string) => join(V.cacheDir(root), catalogName(abs));
const memo = new Map<string, { mtime: number; cat: Catalog }>();
const MEMO_MAX = 256;
const freeze = <T,>(x: T): T => { if (x && typeof x === "object" && !Object.isFrozen(x)) { Object.freeze(x); for (const v of Object.values(x)) freeze(v); } return x; };
/** The catalog of the file as it is now, or null (not indexed, or indexed before it changed). Read once per catalog version per process; every reader shares
 *  that object, so it is frozen: a change (moments.ts addFaces) makes a new catalog and saves it, and a save that fails leaves no reader seeing it. */
export function readCatalog(root: string, abs: string): Catalog | null {
  const file = catalogFile(root, abs), st = statSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  const hit = memo.get(file);
  if (hit && hit.mtime === st.mtimeMs) { memo.delete(file); memo.set(file, hit); return hit.cat; }
  let cat: Catalog;
  try { cat = freeze(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; } // damaged: indexed again
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value!);
  memo.set(file, { mtime: st.mtimeMs, cat });
  return cat;
}

/** Where the words of the file as it is now are kept: one transcript per file version, of the last engine and model that ran. */
export const transcriptFile = (root: string, abs: string) => join(V.cacheDir(root), transcriptName(abs));
/** The saved words of the file as it is now; null when none were made. Whatever engine made them (search and review read them so); one that names no engine is none. Used in place of a transcription only by analyze.ts currentWords. */
export function readWords(root: string, abs: string): { language: string | null; words: { text: string; start: number; end: number }[]; engine: string; model: string | null } | null {
  try {
    const r = JSON.parse(readFileSync(transcriptFile(root, abs), "utf8"));
    return typeof r?.engine === "string" && (r.model === null || typeof r.model === "string") && Array.isArray(r.words) ? r : null;
  } catch { return null; }
}

export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
/** what the measures of a picture say makes it unusable, each with the value that says so (find_moments excludes on these, suggest_shorts warns) */
export function pictureFaults(s: { luma: number; contrast: number; sharp: number }): { reason: "flat" | "dark" | "overexposed" | "blurry"; value: number }[] {
  const flat = s.contrast < 0.03, out: { reason: "flat" | "dark" | "overexposed" | "blurry"; value: number }[] = [];
  if (flat) out.push({ reason: "flat", value: s.contrast });
  if (s.luma < 0.1) out.push({ reason: "dark", value: s.luma }); else if (s.luma > 0.9) out.push({ reason: "overexposed", value: s.luma });
  if (!flat && s.sharp < 0.05) out.push({ reason: "blurry", value: s.sharp });
  return out;
}
/** the quality 0..1 of a picture sample or piece from its measures (sharp, well exposed, contrasty, not frantic) */
export const sampleQuality = (s: { sharp: number; luma: number; contrast: number; motion: number }) =>
  0.35 * clamp01((s.sharp - 0.04) / 0.16) + 0.25 * (1 - clamp01(Math.abs(s.luma - 0.45) / 0.45)) + 0.2 * clamp01(s.contrast / 0.15) + 0.2 * (1 - clamp01((s.motion - 0.04) / 0.12));
/** The start (source seconds, one sample step apart from `from`) of the `len` s window inside [from, to] whose samples score best; the earliest on a tie. null: no measured picture there. */
export function bestWindow(cat: Catalog, from: number, to: number, len: number): number | null {
  const s = cat.samples, n = Math.max(1, Math.round(len / cat.step));
  if (cat.kind === "audio" || !s.luma.length) return null;
  const q = (i: number) => (i < s.luma.length ? sampleQuality({ sharp: s.sharp[i], luma: s.luma[i], contrast: s.contrast[i], motion: s.motion[i] }) : 0);
  let best: number | null = null, top = -1;
  for (let k = 0; from + k * cat.step + len <= to + 1e-6; k++) {
    const i0 = Math.floor((from + k * cat.step) / cat.step + 1e-9);
    let sum = 0;
    for (let j = 0; j < n; j++) sum += q(i0 + j);
    if (sum > top + 1e-9) { top = sum; best = from + k * cat.step; }
  }
  return best === null ? null : r3(best);
}
