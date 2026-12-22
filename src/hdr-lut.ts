// The 3D LUTs PQ and HLG pictures are converted to SDR BT.709 through (color.ts conversionCube), written once into the user cache (never a project)
// under the sha256 of their text, so a changed curve is a new file and a new name in every key built from it (FrameSource's pixelKey, a matte's cache key,
// a Play's file name, a darkness memo). A file already there is used only when its bytes hash to its name; anything else is written again.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { fileStamp } from "./file-stamp.ts";
import { join } from "node:path";
import { conversionCube, conversionOf, usesLut } from "./color.ts";
import { holdFile, releaseFile } from "./holds.ts";
import { writeFile } from "./safe-write.ts";
import { userCache } from "./user-cache.ts";

const texts = new Map<string, { text: string; sha: string }>();
const ready = new Map<string, string>(); // LUT file -> the stat version it had when this process saw it hold its text (a stat per use, its bytes read only when that changed)

/** The LUT text of a PQ or HLG conversion key and its sha256 (made once per process: about 80 ms each). */
function cube(key: string) {
  let c = texts.get(key);
  if (!c) { const text = conversionCube(key); c = { text, sha: createHash("sha256").update(text).digest("hex") }; texts.set(key, c); }
  return c;
}

/** The .cube text of a PQ or HLG conversion key. */
export const lutText = (key: string) => cube(key).text;
/** The sha256 of a conversion's LUT (null: the key converts exactly, with no LUT). */
export const lutSha = (key: string): string | null => (usesLut(key) ? cube(key).sha : null);

/** The LUT file of a PQ or HLG conversion key in <user cache>/luts, written there atomically when it is missing or does not hold its text. */
export function lutFile(key: string): string {
  const { text, sha } = cube(key), base = userCache(), file = join(base, "luts", `${sha}.cube`);
  const seen = ready.get(file);
  if (seen !== undefined && seen === fileStamp(file)) return file;
  let ok = false;
  try { ok = !!lstatSync(file, { throwIfNoEntry: false })?.isFile() && createHash("sha256").update(readFileSync(file)).digest("hex") === sha; } catch { /* unreadable: written again */ }
  if (!ok) writeFile(file, text, base);
  ready.set(file, fileStamp(file) ?? "");
  return file;
}

/** lutFile for an ffmpeg still to start: held from cache cleanup (cache prune area=shared) until releaseFile(file), once per call. Looked at again once it is
 *  held: another process's cleanup may have removed it between the first look and the hold. */
export function holdLut(key: string): string {
  const file = lutFile(key);
  holdFile(file);
  try { return lutFile(key); } catch (e) { releaseFile(file); throw e; }
}

/** The LUTs a set of assets is converted through, by key: part of any cache name that holds converted pixels without naming the filter graph itself. */
export function conversionStamp(assets: Record<string, any> | undefined): string {
  const keys = new Set<string>();
  for (const a of Object.values(assets ?? {})) {
    const key = conversionOf(a);
    if (key && usesLut(key)) keys.add(key);
  }
  return [...keys].sort().map((k) => `${k}:${lutSha(k)!.slice(0, 16)}`).join(",");
}
