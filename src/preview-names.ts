// The names of generated files: a Play's draft, a library still and a chat frame in previews/, a media file's transcript and moment catalog in .agentcut/cache. Each name holds what made it, so a name the
// current timeline would not ask for again is stale (cache.ts lists and removes those first). ui.ts and library.ts write by these names.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { PREVIEW_MIX } from "./audio.ts";
import { fileStamp, timelineStamps } from "./file-stamp.ts";
import { PREVIEW_ENCODE } from "./formats.ts";
import { conversionStamp } from "./hdr-lut.ts";
import { allClips, clipEnd, clipStart, visualPlan, clone, resolve, totalDuration, type Clip, type Timeline } from "./model.ts";
import type { Project } from "./project.ts";
import { PROXY_LONG_SIDE } from "./proxy.ts";
import { ENV, STEP } from "./sound.ts";
import { VERSION } from "./version.ts";
import { cacheDir } from "./vision.ts";

/** what a quick Play is (its scale and the bounded mix of its sound): part of its cache name, so a cached file made under other preview rules is never served */
const QUICK_KEY = createHash("sha1").update(JSON.stringify({ scale: 0.25, mix: PREVIEW_MIX, grade: "HDR conversion and grade after resize, yuv444p", proxy: PROXY_LONG_SIDE, encode: PREVIEW_ENCODE })).digest("hex").slice(0, 8);

/** The smooth slow motion files the project holds, when `tl` asks for any: a Play drawn before prepare repeats frames, and after it is another picture. */
const smoothMade = (p: Project, tl: Timeline) => {
  const dir = cacheDir(p.root);
  return [...allClips(tl.tracks)].some((c) => c.smooth_slow_motion) && existsSync(dir) ? readdirSync(dir).filter((n) => /^smooth-[0-9a-f]+\.mp4$/.test(n)).sort().join() : "";
};

/** The versions of the files `tl` plays and the HDR LUTs it converts through, in short. */
export const playHash = (p: Project, tl: Timeline) => createHash("sha1").update(`${timelineStamps(p, tl)}\n${conversionStamp(tl.assets)}${smoothMade(p, tl)}`).digest("hex").slice(0, 12);

/** The text clips a Play can never show, found once per timeline: a top-level text clip on a track that is not magnetic and that no string of the resolved timeline `r` but its own id names (no clip attaches to it,
 *  matches or ends at it; no "track#n" reference can count it: start and duration are final in `r`, whatever attach_to, match_duration, until_end or end_at made them), and that is not
 *  a transition partner (an implicit dependency). Of these, a range leaves out the ones ending a frame or more before it or
 *  starting a frame or more after it. Nothing else is left out: a clip that might reach the range, or that another clip follows, stays in the name, so the answer for any doubt is a new name. */
function candidates(r: Timeline) {
  const named = new Map<string, number>();
  const walk = (x: unknown) => {
    if (typeof x === "string") named.set(x, (named.get(x) ?? 0) + 1);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.entries(x).forEach(([k, v]) => { if (!(k === "text" && (x as Clip).type === "text")) walk(v); }); // a title's own words are not a reference to a clip
  };
  walk(r);
  const tracks = new Set([...named.keys()].flatMap((s) => { const i = s.lastIndexOf("#"); return i > 0 && /^-?\d+$/.test(s.slice(i + 1)) ? [s.slice(0, i)] : []; }));
  return r.tracks.map((t) => {
    const free = !t.magnetic && !tracks.has(t.id);
    const partners = new Set<Clip>();
    if (free && t.clips.some((c) => c.transition)) for (const { prev } of visualPlan(t)) if (prev) partners.add(prev);
    const lone = (c: Clip) => free && c.type === "text" && (named.get(c.id) ?? 0) === 1 && !partners.has(c);
    return t.clips.map((c) => (lone(c) ? ([clipStart(c), clipEnd(c)] as [number, number]) : null));
  });
}

/** The names of the Plays of the saved timeline `tl`, made once for any number of ranges. A name holds the range, the kind, the AgentCut version that draws it (an upgrade can draw the same timeline otherwise), the versions of the files the timeline plays and the HDR LUTs it converts
 *  through (a source replaced in place is another name, and neither the cached file nor the running job of the old one is used for it), and a digest of the resolved timeline as that range sees it: every
 *  clip, setting, asset and the duration, but not the revision and not the text clips `candidates` leaves out of this range. So an edit the range cannot show (a title far off, another revision of the same picture and sound) keeps the name,
 *  an undo that restores the content gets the old file back, and any edit that could change a frame or a sample of the range is another name.
 *  The timeline is walked, serialized and hashed once: the clips every range keeps are one digest, so a name costs a pass over the range-dependent titles and the digests of the ones it keeps. */
export function playNamer(p: Project, tl: Timeline) {
  const r = resolve(clone(tl)), files = playHash(p, tl), T = totalDuration(r), fps = Number(r.settings.fps), m = 1 / fps;
  const cand = candidates(r), fixed = createHash("sha1").update(`${VERSION}\n${files}\n${T}\n${JSON.stringify({ ...r, revision: undefined, tracks: undefined })}`);
  const optional: { at: string; from: number; to: number; digest: string }[] = [];
  r.tracks.forEach((t, i) => {
    fixed.update(`\n${JSON.stringify({ ...t, clips: undefined })}`);
    t.clips.forEach((c, j) => {
      const s = JSON.stringify(c), w = cand[i][j];
      if (w) { optional.push({ at: `${i}:${j}`, from: w[0], to: w[1], digest: createHash("sha1").update(s).digest("hex") }); fixed.update(`,?${i}:${j}`); }
      else fixed.update(`,${s}`);
    });
  });
  const base = fixed.digest("hex");
  return (first: number, last: number, quick: boolean) => {
    const t0 = first / fps, t1 = last / fps, h = createHash("sha1").update(base);
    for (const o of optional) if (!(o.to <= t0 - m || o.from >= t1 + m)) h.update(`\n${o.at}:${o.digest}`);
    return `play-${h.digest("hex").slice(0, 16)}-f${first}-${last}${quick ? `-quick-${QUICK_KEY}` : ""}.mp4`;
  };
}
export const playName = (p: Project, tl: Timeline, first: number, last: number, quick: boolean) => playNamer(p, tl)(first, last, quick);

/** A Play file the timeline would not ask for again under that name: another content or file version, another AgentCut version, or other preview rules. */
export function playStale(name: string, namer: ReturnType<typeof playNamer>) {
  const m = /^play-[0-9a-f]{16}-f(\d+)-(\d+)(-quick-[0-9a-f]{8})?\.mp4$/.exec(name);
  return !m || namer(Number(m[1]), Number(m[2]), m[3] !== undefined) !== name;
}

/** The transcript of the file at `abs` (as it is now, or at the version `stamp`) in .agentcut/cache. */
export const transcriptName = (abs: string, stamp = fileStamp(abs)) => "words-" + createHash("sha1").update(`${abs}|${stamp}|`).digest("hex").slice(0, 24) + ".json";

/** A library item's still, made once per AgentCut version (the renderer it shows). */
export const libraryName = (kind: string, name: string) => `${kind}-${name}-${VERSION}.jpg`;
export const libraryStale = (file: string) => !file.endsWith(`-${VERSION}.jpg`);

/** A picture the chat pointed at: of the revision the person saw. */
export const chatFrameName = (revision: number, t: number, tag: string) => `frame-r${revision}-${t.toFixed(3)}-${tag}.jpg`;
export const chatFrameStale = (name: string, revision: number) => Number(/^frame-r(\d+)-/.exec(name)?.[1]) !== revision;

/** What a moment catalog holds and how it is measured: part of its name, so a catalog made by other rules is never read. */
export const CATALOG_VERSION = 2; // 2: a file whose container starts late is measured from its first frame
/** The moment catalog of the file at `abs` (as it is now, or at the version `stamp`) in .agentcut/cache: a file replaced in place is another name. */
export const catalogName = (abs: string, stamp = fileStamp(abs)) => "moments-" + createHash("sha1").update(`${abs}|${stamp}|${CATALOG_VERSION}|${STEP}|${ENV}`).digest("hex").slice(0, 20) + ".json";
