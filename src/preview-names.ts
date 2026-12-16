// The names of the files the UI keeps in previews/: a Play's draft, an asset's words, a library still. Each name holds what made it, so a name the
// current timeline would not ask for again is stale (cache.ts lists and removes those first). ui.ts and library.ts write by these names.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { PREVIEW_MIX } from "./audio.ts";
import { fileStamp, timelineStamps } from "./file-stamp.ts";
import { PREVIEW_ENCODE } from "./formats.ts";
import { conversionStamp } from "./hdr-lut.ts";
import type { Timeline } from "./model.ts";
import type { Project } from "./project.ts";
import { PROXY_LONG_SIDE } from "./proxy.ts";
import { VERSION } from "./version.ts";

/** what a quick Play is (its scale and the bounded mix of its sound): part of its cache name, so a cached file made under other preview rules is never served */
const QUICK_KEY = createHash("sha1").update(JSON.stringify({ scale: 0.25, mix: PREVIEW_MIX, grade: "HDR conversion and grade after resize, yuv444p", proxy: PROXY_LONG_SIDE, encode: PREVIEW_ENCODE })).digest("hex").slice(0, 8);

/** The versions of the files `tl` plays and the HDR LUTs it converts through, in short. */
export const playHash = (p: Project, tl: Timeline) => createHash("sha1").update(`${timelineStamps(p, tl)}\n${conversionStamp(tl.assets)}`).digest("hex").slice(0, 12);

/** The file in previews/ui of a Play of frames [first, last) of the saved timeline `tl`: named by its revision, range, kind, the versions of the files it plays and the HDR LUTs it converts through,
 *  so a source replaced in place (no edit, so no new revision) is another name, and neither the cached file nor the running job of the old one is used for it. */
export const playName = (p: Project, tl: Timeline, first: number, last: number, quick: boolean) =>
  `play-r${tl.revision}-f${first}-${last}-${playHash(p, tl)}${quick ? `-quick-${QUICK_KEY}` : ""}.mp4`;

/** A Play file of another revision, other file versions or other preview rules than these: none the page asks for again. */
export function playStale(name: string, revision: number, hash: string) {
  const m = /^play-r(\d+)-f\d+-\d+-([0-9a-f]{12})(?:-quick-([0-9a-f]{8}))?\.mp4$/.exec(name);
  return !m || Number(m[1]) !== revision || m[2] !== hash || (m[3] !== undefined && m[3] !== QUICK_KEY);
}

/** The words of the file at `abs` (as it is now) in previews/ui/transcripts. */
export const transcriptName = (abs: string) => createHash("sha1").update(`${abs}|${fileStamp(abs)}|`).digest("hex").slice(0, 24) + ".json";

/** A library item's still, made once per AgentCut version (the renderer it shows). */
export const libraryName = (kind: string, name: string) => `${kind}-${name}-${VERSION}.jpg`;
export const libraryStale = (file: string) => !file.endsWith(`-${VERSION}.jpg`);

/** A picture the chat pointed at: of the revision the person saw. */
export const chatFrameName = (revision: number, t: number, tag: string) => `frame-r${revision}-${t.toFixed(3)}-${tag}.jpg`;
export const chatFrameStale = (name: string, revision: number) => Number(/^frame-r(\d+)-/.exec(name)?.[1]) !== revision;

export const UI_PREVIEWS = (root: string) => join(root, "previews", "ui");

/** What a moment catalog holds and how it is measured: part of its name, so a catalog made by other rules is never read. */
export const CATALOG_VERSION = 1;
/** The moment catalog of the file at `abs` (as it is now) in .agentcut/cache: a file replaced in place is another name. */
export const catalogName = (abs: string) => "moments-" + createHash("sha1").update(`${abs}|${fileStamp(abs)}|${CATALOG_VERSION}`).digest("hex").slice(0, 20) + ".json";
