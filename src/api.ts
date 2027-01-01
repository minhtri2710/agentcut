// High-level API shared by the CLI and the MCP server. Every function returns JSON-able objects.
import { createHash } from "node:crypto";
import { basename, extname, isAbsolute, join, resolve as presolve } from "node:path";
import * as AN from "./analyze.ts";
import * as AFX from "./audiofx.ts";
import { loadCanvas } from "./canvas.ts";
import * as FB from "./feedback.ts";
import * as FMT from "./formats.ts";
import { fontsKnown, listFonts, needsProbe } from "./fonts.ts";
import { closeFrameCache, frameCacheSize, frameCacheVideoLayers, type FrameResult, preparedFiles, unsmoothed, renderCachedFrame } from "./frame-cache.ts";
import { holdFile, releaseFile } from "./holds.ts";
import { LOOKS } from "./color.ts";
import { read } from "./colormatch.ts";
import { pictureSide } from "./ops-color.ts";
import { needFfmpeg, preRoll, probe as probeMedia } from "./media.ts";
import { own } from "./own.ts";
import { scopes as frameScopes } from "./scopes.ts";
import * as M from "./model.ts";
import * as SUB from "./subtitles.ts";
import { applyOps, opsDoc as opsDocs, OPS } from "./ops.ts";
import { changed, hashFile, withHashes } from "./file-hash.ts";
import { fileStamp } from "./file-stamp.ts";
import { attachPrepared, attachStems } from "./ops-vision.ts";
import * as CACHE from "./cache.ts";
import * as MOM from "./moments.ts";
import * as SHORTS from "./shorts.ts";
import { readSpeech, type ReadOpts } from "./passages.ts";
import { listCuts, listWords, roughOptions, transcriptToken, wordClip } from "./ops-words.ts";
import * as ING from "./ingest.ts";
import * as BANK from "./soundbank.ts";
import { makeLimiter, turn } from "./proc.ts";
import * as PREP from "./prepare.ts";
import { analyzeSubject, modelCached, visionEngine } from "./vision.ts";
import { DIRECTIONS } from "./directions.ts";
import { COMPOSITIONS } from "./motion.ts";
import { CAPTION_PRESETS, TEMPLATES, TEXT_PRESETS } from "./presets.ts";
import { cleanWhy } from "./why.ts";
import { checkAuthor, checkWhy, findProject, MAX_HISTORY, Project, refuseSource, requireRevision, summarize } from "./project.ts";
import { writeFileWhenFree } from "./safe-write.ts";
import { sfxLead, sfxRequest, sfxWav } from "./sfx.ts";
import { checkLargeDelete, checkOnly, checkScope, parseOnly, requireOnly, diffTimelines, type Scope } from "./changes.ts";

export { closeFrameCache, frameCacheSize, frameCacheVideoLayers };

const renderMod = async () => { await loadCanvas(); return import("./render.ts"); };
const TEXTY = /"(text|words|srt|preset|apply_template|add_captions|add_voiceover|font)"/;

export const openProject = (p?: string) => new Project(findProject(p));
/** The font checks of validate need Skia in two cases, and only then is it loaded (the edit path otherwise never draws): a text or captions clip holds a
 *  character the glyph probe draws (fonts.ts needsProbe), or the family list is not known without Skia (no cache that matches the font folders),
 *  so an unknown font name could not be reported. Loading rewrites the cache, so the next call needs no load. A timeline that cannot be walked loads it. */
const loadForText = async (tl: M.Timeline) => {
  try {
    const texts = [...M.allClips(tl.tracks)].map(M.fontSample).filter((s): s is string => s !== null);
    if (!texts.length || (fontsKnown() && !texts.some((s) => [...s].some(needsProbe)))) return;
  } catch { /* fall through: validate reports what is wrong, and a font check may still run */ }
  await loadCanvas();
};
/** A layer that hides everything under it while it lasts: a full-canvas, fully opaque picture placed plainly (nothing that moves, shrinks, fades or blends it). */
function hidesBelow(tl: M.Timeline, c: M.Clip) {
  if (c.enabled === false || Number(c.opacity ?? 1) < 1 || (c.blend ?? "normal") !== "normal"
    || ["size", "x", "y", "position", "scale", "scale_x", "scale_y", "rotation", "motion", "enter", "exit", "mask", "keyframes", "corners", "radius", "transition"].some((k) => c[k] != null)) return false;
  return M.isOpaqueClip(tl, c);
}
const minus = (spans: [number, number][], cuts: [number, number][]) =>
  cuts.reduce((acc, [a, b]) => acc.flatMap(([x, y]): [number, number][] => [[x, Math.min(y, a)], [Math.max(x, b), y]]).filter(([x, y]) => y - x > 1e-6), spans);
/** The spans in which each enabled video clip plays and can be seen (compounds included, in timeline time), for the render's frozen_picture check: a layer above that hides it takes its span out. */
function seenVideo(tl: M.Timeline) {
  const out: { id: string; start: number; end: number }[] = [];
  const walk = (tracks: M.Track[], at: (t: number) => number, win: [number, number], above: [number, number][]) => {
    const shown = tracks.filter((t) => !t.hidden && t.kind !== "audio");
    shown.forEach((tr, i) => {
      const cover = (k: M.Clip): [number, number][] => {
        if (!hidesBelow(tl, k)) return [];
        const s = M.clipStart(k);
        return minus([[s, M.clipEnd(k)]], M.seeThroughWindows(k).map(([a, b]) => [s + a, s + b])).map(([a, b]) => [at(a), at(b)]);
      };
      const upper = [...above, ...shown.slice(i + 1).flatMap((u) => u.clips.flatMap(cover))];
      tr.clips.forEach((c, ci) => {
        const covers = [...upper, ...tr.clips.slice(ci + 1).flatMap(cover)]; // a later clip of the same track is drawn over it where they overlap
        if (c.enabled === false || Number(c.opacity ?? 1) === 0 && !c.keyframes?.opacity) return; // a layer drawn at opacity 0 shows nothing of itself or what it nests
        const span: [number, number] = [Math.max(win[0], at(M.clipStart(c))), Math.min(win[1], at(M.clipEnd(c)))];
        if (span[1] - span[0] <= 1e-6) return;
        if (c.type === "compound" && Array.isArray(c.tracks)) {
          const s = M.clipStart(c), cin = M.parseTime(c.in ?? 0), sp = Number(c.speed ?? 1) || 1;
          walk(c.tracks, (t) => at(s + (t - cin) / sp), span, covers);
        } else if (c.type === "video" && !c.freeze)
          out.push(...minus([span], covers).map(([x, y]) => ({ id: c.id, start: x, end: y })));
      });
    });
  };
  walk(tl.tracks, (t) => t, [-Infinity, Infinity], []);
  return out;
}

/** timeline ready to draw: absolute paths + prepared background mattes (EditError not_prepared if prepare is needed). Synchronous: the media of
 *  a matte or stem must be hashed already, else NeedsHash (file-hash.ts), so call it through ready or withHashes. */
export const drawable = (p: Project, tl: M.Timeline, final = false) => attachPrepared(p.absolutized(tl), p.root, final);
/** drawable, its media hashed first */
const ready = (p: Project, tl: M.Timeline, signal?: AbortSignal) => withHashes(() => drawable(p, tl), signal);
/** ready, and its mattes and stems held until release is called */
const readyHeld = (p: Project, tl: M.Timeline, signal?: AbortSignal) => withHashes(() => { const draw = drawable(p, tl); return { draw, release: holdPrepared(draw) }; }, signal);
/** Hold the mattes and stems of a timeline ready to draw, so that no cache cleanup removes one a long job has yet to read; the function returned lets go of them (call it once).
 *  Called with no await after drawable or attachStems, which found the files there. */
function holdPrepared(draw: M.Timeline) {
  const files = preparedFiles(draw);
  files.forEach(holdFile);
  return () => files.forEach(releaseFile);
}
/** write an output file; files in previews/ keep that folder under its automatic size cap */
async function writeOut(p: Project | null, out: string, data: string | Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted(); // a caller that went away gets no file
  if (p) refuseSource(p.root, p.load(), out);
  await writeFileWhenFree(out, data, p?.root, signal);
  if (p) CACHE.capPreviews(p, out);
}

function brief(issues: M.Issue[], limit = 15) {
  const errs = issues.filter((i) => i.level === "error"), warns = issues.filter((i) => i.level === "warning");
  return { errors: errs.length, warnings: warns.length, issues: [...errs, ...warns].slice(0, limit) };
}

export function create(path: string, o: { preset?: string; width?: number; height?: number; fps?: number; name?: string; empty?: boolean } = {}) {
  const p = Project.create(path, o);
  const tl = p.load();
  return { project: p.root, revision: tl.revision, settings: tl.settings, tracks: tl.tracks.map((t) => t.id),
    next: "apply_ops [{op:'add_clip', track:'main', src:'/abs/clip.mp4'}] or [{op:'apply_template', name:'promo', ...}] with revision 0 (every result returns the next one), then contact_sheet, then render" };
}

export async function info(project?: string, fmt: "summary" | "json" | "both" = "summary") {
  const p = openProject(project);
  await loadForText(p.load());
  const tl = p.load(); // read after the wait, so what is reported is what is on disk now
  const out: M.Dict = { project: p.root, revision: tl.revision, duration: M.totalDuration(M.resolve(tl)), ...brief(p.validate(tl)) };
  if (fmt !== "json") out.summary = summarize(tl);
  if (fmt !== "summary") out.timeline = tl;
  return out;
}

/** A batch's identity for an issue of `tl` (resolved, as validated): tracks are named by id and a clip with a unique id by that id alone,
 *  so inserting, moving or compounding a track or clip does not make an old issue look new. Copies of a duplicated id (a saved invalid state)
 *  are told apart by their order among the copies (`<"x"#2>`), so a batch that adds another copy raises a new error; `bare` keys them by id
 *  alone, which `before` also holds so that the copy left after a repair keeps its old issues. */
const issueKeyer = (tl: M.Timeline) => {
  const count = new Map<string, number>(), nth = new Map<string, number>(), ord = new Map<M.Clip, number>();
  for (const c of M.allClips(tl.tracks)) if (c?.id) count.set(c.id, (count.get(c.id) ?? 0) + 1);
  for (const c of M.allClips(tl.tracks)) if (c?.id && count.get(c.id)! > 1) { nth.set(c.id, (nth.get(c.id) ?? 0) + 1); ord.set(c, nth.get(c.id)!); }
  return (i: M.Issue, bare = false) => issueKey(tl, bare ? new Map() : ord, i);
};
function issueKey(tl: M.Timeline, ord: Map<M.Clip, number>, i: M.Issue) {
  let key = i.path.match(/^[^.]*/)![0], rest = i.path.slice(key.length), level: M.Track[] | undefined = tl.tracks;
  for (let m: RegExpMatchArray | null; level && (m = rest.match(/^\.tracks\[(\d+)\]/)); ) {
    const tr: M.Track | undefined = level[+m[1]];
    rest = rest.slice(m[0].length); level = undefined;
    key += tr?.id ? `.tracks{${JSON.stringify(tr.id)}}` : m[0];
    const cm = rest.match(/^\.clips\[(\d+)\]/);
    if (!cm) break;
    const c: M.Clip | undefined = tr?.clips?.[+cm[1]];
    rest = rest.slice(cm[0].length);
    const tag = c && typeof c === "object" ? `<${c.id ?? "?"}>` : "";
    if (tag && rest.startsWith(tag)) rest = rest.slice(tag.length);
    key = c?.id ? `<${JSON.stringify(c.id)}${ord.has(c) ? `#${ord.get(c)}` : ""}>` : `${key}${cm[0]}`;
    level = c?.tracks;
  }
  return `${key}${rest}|${i.message.replace(/\.tracks\[\d+\]\.clips\[\d+\]</g, "<")}`;
}

/** `revision` must be written by every call that saves (a dry run may leave it out, and a revision it gives is still checked). */
/** expect: the batch saves only if it gives this very timeline (propose's digest), its media named with propose's stamp and the bytes it copies into media/
 *  the ones reviewed (copies): an approved proposal is the one reviewed. speech: the review heard estimated speech (Project.deferSpeech), so the batch is checked
 *  against the digest once more with estimated speech, and only then applied with the real engine, whose lengths the review could not know. */
type ApplyOpts = { allowInvalid?: boolean; label?: string; author?: string; why?: string; signal?: AbortSignal; expect?: Expect; scope?: Scope; only?: string[]; allowLargeDelete?: boolean } & ({ dryRun: true; revision?: number } | { dryRun?: false; revision: number | undefined });
export type Expect = { digest: string; stamp: number; copies: Record<string, string>; speech: boolean };
const digest = (tl: M.Timeline) => createHash("sha256").update(JSON.stringify(tl)).digest("hex");

/** author: who is making the change (required unless dryRun: the history entry records it; see checkAuthor). revision: the revision the caller based the ops on, required unless dryRun
 *  (missing_revision; a stale one is EditError "conflict", which names who changed the project): the batch never lands on a state the caller did not see, since ids are reused.
 *  An op that needs a transcription, speech, a silence scan or beats throws AN.NeedsAnalysis; the analysis runs here (async, stopped by `signal`),
 *  is kept until the call ends, and the batch is re-run from a fresh load, checked against the revision again. A round collects the analyses of every op it reaches,
 *  so the rounds are one per level of analyses that need each other (speech, then the silence scan of that speech), plus the last.
 *  A conflict ends the call and the analysis with it: the resend runs it again. scope: what the chat run may change (changes.ts checkScope); only: the existing clips this batch
 *  may change (changes.ts checkOnly). Both are checked, a dry run too; else out_of_scope. A batch that deletes a large part of the timeline is refused (large_delete,
 *  changes.ts checkLargeDelete) unless the call says it is meant: allowLargeDelete, or only, which then names every deleted clip. The person's own edits and
 *  the batches they approve pass allowLargeDelete. */
export async function apply(project: string | undefined, ops: M.Dict[] | M.Dict, o: ApplyOpts) {
  o.signal?.throwIfAborted();
  const list = Array.isArray(ops) ? ops : ops && typeof ops === "object" ? ops.ops ?? [ops] : undefined;
  if (!Array.isArray(list)) throw new M.EditError("ops must be an array of op objects, or one op object", "bad_request", "each op is {op: name, ...args}");
  parseOnly(o.only);
  checkWhy(o.why); // a refused reason fails before any analysis, a dry run too
  if (!o.dryRun) { checkAuthor(o.author); requireRevision(o.revision); } // before any analysis or font work: a call with no identity or no revision does nothing
  if (o.expect?.speech && !o.dryRun) await rounds(project, list, { ...o, dryRun: true }); // the reviewed batch, as reviewed (no engine); a conflict ends here
  return (await rounds(project, list, o)).result;
}

/** A batch to show a person before it applies (the UI chat's review): a dry run on `revision` that also lists what it would change (changes.ts) and
 *  the expect that binds apply to it: the same ops on the same revision must give the same timeline again, or the apply is a conflict and saves nothing.
 *  states: what to preview; held: the folder with the media the batch made, which states.next plays and the caller removes (Project.holdStaged). */
export async function propose(project: string | undefined, ops: M.Dict[], o: { revision: number | undefined; author: string; why?: string; allowInvalid?: boolean; signal?: AbortSignal; scope?: Scope; only?: string[] }) {
  parseOnly(o.only);
  checkAuthor(o.author); checkWhy(o.why); requireRevision(o.revision);
  if (!Array.isArray(ops)) throw new M.EditError("ops must be an array of op objects", "bad_request", "each op is {op: name, ...args}");
  const r = await rounds(project, ops, { dryRun: true, revision: o.revision, author: o.author, allowInvalid: o.allowInvalid, signal: o.signal, scope: o.scope, only: o.only, allowLargeDelete: true }, true);
  const side = (tl: M.Timeline) => ({ revision: tl.revision, duration: +M.totalDuration(M.resolve(M.clone(tl))).toFixed(3) });
  // the preview draws the media the batch made from where it is held; what is compared and applied keeps the media/ paths
  const next = M.clone(r.next);
  for (const a of Object.values(next.assets)) a.path = r.held?.files.get(a.path!) ?? a.path;
  return { ...r.result, held: r.held?.dir, before: side(r.before), after: side(r.next), ...diffTimelines(r.before, r.next), expect: { digest: digest(r.next), stamp: r.stamp, copies: r.copies, speech: r.result.speech_estimated === true } satisfies Expect,
    states: { before: r.before, next } };
}

/** A picture of a timeline state that is not saved (a proposal a person compares): the exact renderer at t, JPEG at `scale`. A t at or past its end has no
 *  picture (another state's frame there would be shown as this one's); that, or a state that cannot be drawn (invalid, or a file a dry run copied and then
 *  discarded), is the reason instead. */
export async function stateFrame(project: string | undefined, tl: M.Timeline, t: number, scale: number, signal?: AbortSignal): Promise<{ data: Buffer } | { error: string }> {
  const p = openProject(project);
  try {
    signal?.throwIfAborted();
    p.requireValid(tl);
    const T = M.totalDuration(M.resolve(M.clone(tl)));
    if (!(T > 0)) return { error: "the timeline is empty" };
    const { renderFrame } = await renderMod();
    if (!(t >= 0 && t < T)) return { error: `no frame at ${t} s: this version runs 0-${+T.toFixed(3)} s` };
    return { data: (await renderFrame(await ready(p, tl, signal), t, scale, "jpeg")).data };
  } catch (e: any) {
    if (signal?.aborted) throw e;
    return { error: e?.message ?? String(e) };
  }
}

/** A whole stretch of a timeline state that is not saved (a version a person auditions), as a preview .mp4 at out (the UI's quick Play rules: a quarter-size
 *  picture, the sound mixed unnormalized), with what the person weighs besides watching: its length, whether it has sound, its loudness and the output QA (size, fps,
 *  length, sound, frozen and flashing picture). Nothing of the project is written: the state is drawn from memory and the file goes where out says. */
export async function stateRender(project: string | undefined, tl: M.Timeline, o: { out: string; start: number; end: number; signal?: AbortSignal; progress?: (d: number, n: number) => void }) {
  const p = openProject(project);
  o.signal?.throwIfAborted();
  p.requireValid(tl);
  await renderMod();
  const { renderVideo } = await import("./encode.ts");
  const { draw, release } = await readyHeld(p, tl, o.signal);
  try {
    const res: M.Dict = await renderVideo(draw, p.root, o.out, { start: o.start, end: o.end, scale: 0.25, quality: "draft", workers: 1, preview: true, fontDirs: [join(p.root, "fonts")], progress: o.progress, signal: o.signal });
    const want = { duration: res.duration as number, width: res.width as number, height: res.height as number, fps: res.fps as number, has_audio: !!res.has_audio };
    const [qa, loudness] = await Promise.all([
      AN.outputQa(o.out, want, seenVideo(M.resolve(M.clone(tl))), o.start, o.signal).catch((e: any) => ({ ok: false, issues: [{ type: "qa_skipped", message: String(e?.message ?? e) }] })),
      want.has_audio ? AN.loudness(o.out, o.signal).catch(() => null) : Promise.resolve(null),
    ]);
    return { output: o.out, range: res.range as [number, number], duration: want.duration, has_audio: want.has_audio, loudness, qa };
  } finally { release(); }
}

/** A reviewed batch's media, bound by their bytes (into `into`, path -> sha256): the files of the assets it adds or points elsewhere, and of those its added or
 *  changed clips use. The person judged those pictures and sounds; a file changed in place keeps its probe (size, codec, length), so only its bytes tell.
 *  Only proposals and their approval hash (ui.ts review mode), never a plain apply. */
async function bindMedia(p: Project, before: M.Timeline, next: M.Timeline, into: Map<string, string>, signal?: AbortSignal) {
  const was = new Map([...M.allClips(before.tracks)].map((c) => [c.id, JSON.stringify(c)])), ids = new Set<string>();
  for (const c of M.allClips(next.tracks)) if (typeof c.asset === "string" && was.get(c.id) !== JSON.stringify(c)) ids.add(c.asset);
  for (const [k, a] of Object.entries(next.assets ?? {})) if (JSON.stringify(before.assets?.[k]) !== JSON.stringify(a)) ids.add(k);
  const read: { path: string; stamp: string | null }[] = [];
  for (const k of ids) {
    const a = next.assets?.[k], key = a?.path && p.rel(p.abs(a.path));
    if (!key || into.has(key) || p.isStaged(p.abs(a.path!))) continue; // copies are hashed as they are made; speech the batch makes is bound by expect.speech
    const path = p.abs(a.path!);
    try { // the bytes, not the memo: a stamp may not tell a rewrite, and this check is what the person's review rests on
      const got = await hashFile(path, signal, true);
      into.set(key, got.sha); read.push({ path, stamp: got.stamp });
    } catch (e: any) {
      signal?.throwIfAborted();
      if (e instanceof M.EditError) throw e;
      into.set(key, `unreadable: ${e?.code ?? e?.message ?? e}`);
    }
  }
  const late = read.find((x) => fileStamp(x.path) !== x.stamp); // rewritten while a later one was read
  if (late) throw changed(late.path);
}

/** bind: a proposal, whose copies into media/ and media it uses are hashed for the expect (bindMedia), and whose staged files are held for its preview */
async function rounds(project: string | undefined, list: M.Dict[], o: ApplyOpts, bind = false) {
  if (TEXTY.test(JSON.stringify(list))) await loadCanvas(); // glyph coverage checks for fonts/presets
  o.signal?.throwIfAborted();
  const p = openProject(project);
  if (o.expect) p.stamp = o.expect.stamp;
  p.deferSpeech = !!o.dryRun;
  p.author = o.author;
  p.signal = o.signal;
  if (o.expect || bind) p.copies = new Map();
  try { return await applyRounds(p, list, o, bind); } finally { await AN.release(p); }
}

/** The reason a batch records when its caller gave none: only ops whose result already says why they did what they did (a direction with what its beats did, a template), never a guess for a plain edit. */
function autoWhy(results: M.Dict[]): string | undefined {
  for (const r of results) {
    const text = r.op === "apply_direction" ? `direction '${r.direction}': ${r.beats}` : r.op === "apply_template" ? `template '${r.template}'` : undefined;
    if (text) return cleanWhy(text);
  }
  return undefined;
}

/** A write that pushed its history stack past the cap (MAX_HISTORY entries) deleted the oldest ones: the result says how many, so undo's reach is never cut silently. */
export const historyDropped = (n: number) => (n ? { history_dropped: n, history_hint: `the history keeps the newest ${MAX_HISTORY} entries of each stack: its ${n} oldest were deleted, so undo or redo cannot reach them` } : {});

const TAKES_CLIPS = new Set(["remove_clip", "remove_track", "remove_asset", "replace_timeline"]);

async function applyRounds(p: Project, list: M.Dict[], o: ApplyOpts, hold: boolean) {
  const only = parseOnly(o.only);
  let scopeChecked = (!o.scope && !only) || !!o.dryRun;
  let deleteChecked = !!(o.allowLargeDelete || only || o.dryRun);
  for (;;) {
    o.signal?.throwIfAborted();
    const tl = p.load();
    await loadForText(tl);
    o.signal?.throwIfAborted();
    if (o.revision !== undefined) p.checkRevision(o.revision, tl.revision);
    if (only) requireOnly(tl, only);
    const cur = M.resolve(structuredClone(tl)); // validate resolves a copy, so its paths index the resolved order
    const curKey = issueKeyer(cur), before = new Set(p.validate(cur).filter((i) => i.level === "error").flatMap((i) => [curKey(i), curKey(i, true)]));
    let saved = false, dropped = 0; // files the ops wrote into media/ stay only when the batch is saved
    try {
      const [next, results] = await applyOps(p, tl, list);
      o.signal?.throwIfAborted(); // probing yields: a call cancelled meanwhile saves nothing
      checkScope(tl, next, o.scope);
      checkOnly(tl, next, only);
      if (!only && !o.allowLargeDelete) checkLargeDelete(tl, next, new Set(list.filter((x) => x.op === "relink_asset").map((x) => String(x.id))));
      const issues = p.validate(next);
      const nextKey = issueKeyer(next), added = issues.filter((i) => i.level === "error" && !before.has(nextKey(i)));
      if (added.length && !o.allowInvalid)
        throw new M.EditError(`batch rejected: it would add ${added.length} validation error(s); nothing was changed`, "validation_failed",
          added[0].hint ?? "fix the listed fields and resend the whole batch", undefined, { issues: added.slice(0, 15) });
      if (p.copies) await bindMedia(p, tl, next, p.copies, o.signal);
      const copies = Object.fromEntries([...(p.copies ?? [])].sort(([a], [b]) => (a < b ? -1 : 1)));
      if (o.expect && ((digest(next) !== o.expect.digest && (o.dryRun || !o.expect.speech)) || JSON.stringify(copies) !== JSON.stringify(o.expect.copies)))
        throw new M.EditError("the batch no longer gives the result that was reviewed (a file it reads changed); nothing was changed", "conflict", "propose the batch again so the person reviews what it does now");
      if (!o.dryRun && list.length) { // an empty batch applies nothing: no revision, no undo entry, redo stays
        o.signal?.throwIfAborted();
        const names = [...new Set(list.map((x) => x.op))].join(", "); // the label keeps whole op names within 120 chars
        dropped = (await p.save(next, o.label ?? (names.length <= 120 ? names : names.slice(0, names.lastIndexOf(", ", 120))), o.author, o.why ?? autoWhy(results), o.signal)).dropped; saved = true;
      }
      const prep = results.some((r) => r.pending) ? { prepare_needed: true, next: "prepare (vision requests recorded; preview/render need them)" } : {};
      const speech = p.speechEstimated ? { speech_estimated: true, speech_note: "a dry run speaks nothing: each voiceover is silence of an estimated length; the real speech is made (and any provider used) only when the batch is saved" } : {};
      return { before: tl, next, stamp: p.stamp, copies, held: hold ? p.holdStaged() : undefined, result: { ok: true, project: p.root, dry_run: !!o.dryRun, revision: next.revision, results, duration: M.totalDuration(next), ...brief(issues), ...prep, ...speech, ...historyDropped(dropped) } };
    } catch (e) {
      if (!(e instanceof AN.NeedsAnalysis)) throw e;
      // a batch limited by scope or only that speaks is first checked with estimated speech: a batch out of bounds makes no request to a speech provider (no charge)
      const speaks = e.reqs.some((r) => r.kind === "tts");
      if (speaks && !scopeChecked) { scopeChecked = deleteChecked = true; await rounds(p.root, list, { ...o, dryRun: true }); }
      // a batch with an op that takes clips away is checked for a large deletion before any request too; only that refusal counts here, since an op that needs
      // the real speech (remove_silence on the new voice) fails on the estimate, and the batch itself is judged after it has spoken
      if (speaks && !deleteChecked && list.some((x) => TAKES_CLIPS.has(x.op))) {
        deleteChecked = true;
        await rounds(p.root, list, { ...o, dryRun: true }).catch((x) => { if (x?.code === "large_delete") throw x; });
      }
      for (const r of e.reqs) await AN.compute(p, r, o.signal);
    } finally { p.discardStaged(saved); }
  }
}

export async function validate(project?: string) {
  const p = openProject(project);
  await loadForText(p.load());
  const issues = p.validate();
  return { valid: !issues.some((i) => i.level === "error"), ...brief(issues, 100) };
}

const stillFmt = (out: string) => (/\.png$/i.test(out) ? "png" : "jpeg");
/** A caller's output path: an absolute one as given (the OS resolves its symlinks before any ".."), a relative one against the working directory. */
const given = (out: string) => (isAbsolute(out) ? out : presolve(out));
const outPath = (p: Project, out: string | undefined, dflt: string) => (out ? given(out) : join(p.root, dflt));

/** Output scale: a finite number in (0, 4]; `undefined` takes `dflt`. Frames, sheets, scopes and renders share it. */
const scaleOf = (v: number | undefined, dflt: number) => {
  if (v === undefined) return dflt;
  if (!(typeof v === "number" && v > 0 && v <= MAX_SCALE)) throw new M.EditError(`scale must be a number above 0 and at most ${MAX_SCALE}, got ${JSON.stringify(v)}`, "bad_value", "0.5 is half size, 1 is the timeline size");
  return v;
};
const MAX_SCALE = 4, MAX_SHEET_TILES = 64;
const MOTION_FRAMES = [2, 24] as const, TILE_WIDTH = [16, 4096] as const;

/** A number argument that must lie in [lo, hi] (above lo when `open`), a whole number when `whole`; undefined is the default. Refused, never clamped. */
function inRange(name: string, v: unknown, lo: number, hi = Infinity, o: { whole?: boolean; open?: boolean } = {}) {
  if (v === undefined) return;
  const ok = typeof v === "number" && Number.isFinite(v) && (o.open ? v > lo : v >= lo) && v <= hi && (!o.whole || Number.isInteger(v));
  if (!ok) throw new M.EditError(`${name} must be ${o.whole ? "a whole number" : "a number"} ${hi === Infinity ? `${o.open ? "above" : "of at least"} ${lo}` : `from ${lo} to ${hi}`}, got ${JSON.stringify(v)}`, "bad_value");
}

/** One rendered frame as encoded bytes (no file written). */
/** `revision`: draw the state of that revision as the history keeps it (a before/after comparison), not project.json; drawn by the same renderer, never cached.
 *  `light` (with reuse): a drag's picture, drawn by an interactive Renderer (render.ts), not the exact one */
export async function frameImage(project: string | undefined, t: number | string, o: { scale?: number; guides?: boolean; format?: "png" | "jpeg"; reuse?: boolean; light?: boolean; signal?: AbortSignal; revision?: number } = {}): Promise<FrameResult> {
  o.signal?.throwIfAborted();
  const p = openProject(project);
  const tl = o.revision === undefined ? p.load() : p.stateAt(o.revision);
  if (o.reuse && o.revision === undefined) {
    let scale: number;
    try { scale = scaleOf(o.scale, 0.5); }
    catch { return frameImage(project, t, { ...o, reuse: false }); }
    return renderCachedFrame({
      p, tl, scale, light: !!o.light, t, guides: !!o.guides, format: o.format ?? "jpeg", signal: o.signal, drawable, renderMod,
    });
  }
  p.requireValid(tl);
  const tt = M.frameTime(tl, t, "t");
  const { renderFrame } = await renderMod();
  const draw = await ready(p, tl, o.signal);
  return { t: tt, revision: tl.revision, data: (await renderFrame(draw, tt, scaleOf(o.scale, 0.5), o.format ?? "jpeg", !!o.guides, o.signal)).data, ...unsmoothed(draw) };
}

/** The picture match_color measures of clip id at timeline time t (PNG, longest side 640): what the page's region picker shows. A revision that is not the
 *  project's now is a conflict: a region is only put on the state the person sees. */
export async function matchPicture(project: string | undefined, o: { id: string; t: number; revision: number; signal?: AbortSignal }): Promise<Buffer> {
  o.signal?.throwIfAborted();
  const p = openProject(project), tl = p.load();
  p.checkRevision(o.revision, tl.revision);
  const side = pictureSide(p, tl, o.id, o.t), pic = await read(side, side.source.color, o.signal, 640);
  await loadCanvas();
  const { createCanvas, ImageData } = await import("@napi-rs/canvas");
  const canvas = createCanvas(pic.w, pic.h);
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pic.px), pic.w, pic.h), 0, 0);
  return canvas.encode("png");
}

/** The frame a person points at for the chat (ui.ts): the exact picture of `revision` at t, written to `out` (JPEG; not when `signal` has aborted), and the clips drawn in region
 *  [x, y, w, h] (0..1 of the frame) with their clip time and source time. A revision that is not the project's now is a conflict: the person saw another state. */
export async function frameNote(project: string | undefined, revision: number, t: number, region: [number, number, number, number], out: string, signal?: AbortSignal) {
  const p = openProject(project), tl = p.load();
  p.checkRevision(revision, tl.revision);
  p.requireValid(tl);
  const tt = M.frameTime(tl, t, "t");
  const { Renderer, encodeStill } = await renderMod(), r = new Renderer(await ready(p, tl, signal), scaleOf(undefined, 0.5));
  let data: Buffer, clips;
  try { data = encodeStill(await r.frame(tt, false, signal), "jpeg"); clips = await r.clipsAt(tt, region); }
  finally { await r.close(); }
  // written last: nothing is awaited after the write, so a caller that goes away leaves no picture behind
  await turn(signal);
  await writeOut(p, out, data, signal);
  return { revision: tl.revision, t: tt, region, image: out, clips };
}

/** load what a render needs before the first one is asked for (the UI's quick Play) */
export async function warmPlay() { await import("./encode.ts"); }

/** A preview region [x, y, w, h], each canvas px or "N%" of the canvas side, as whole canvas px; refused, never clamped. */
function regionPx(v: unknown, st: M.Timeline["settings"]): [number, number, number, number] {
  const bad = (why: string) => new M.EditError(`region ${why}, got ${JSON.stringify(v)}`, "bad_value", `[x, y, width, height] inside the ${st.width}x${st.height} canvas, in px or percent, e.g. [0, 0, "50%", "25%"]`);
  if (!Array.isArray(v) || v.length !== 4 || !v.every((n) => (typeof n === "number" ? Number.isFinite(n) : typeof n === "string" && /^\s*-?(\d+\.?\d*|\.\d+)\s*(px|%)?\s*$/.test(n)))) throw bad("must be four lengths [x, y, width, height]");
  const [x, y, w, h] = v.map((n, i) => M.parseLen(n, i % 2 ? st.height : st.width));
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > st.width + 1e-6 || y + h > st.height + 1e-6) throw bad("must have a size and lie inside the canvas");
  const x0 = Math.round(x), y0 = Math.round(y), pw = Math.round(x + w) - x0, ph = Math.round(y + h) - y0;
  if (pw < 1 || ph < 1) throw bad("must hold at least one pixel");
  return [x0, y0, pw, ph];
}

export async function frame(project: string | undefined, t: number | string, o: { out?: string; scale?: number; region?: unknown; guides?: boolean; signal?: AbortSignal } = {}) {
  const tt = M.parseTime(t);
  if (o.region !== undefined) return frameRegion(project, tt, o);
  const out = outPath(openProject(project), o.out, `previews/frame-${tt.toFixed(2).padStart(7, "0")}s.jpg`);
  const { data: png, smooth_missing } = await frameImage(project, tt, { scale: o.scale, guides: o.guides, format: stillFmt(out), signal: o.signal });
  await writeOut(openProject(project), out, png, o.signal);
  return { image: out, t: tt, bytes: png.length, ...(smooth_missing ? { smooth_missing } : {}) };
}

/** frame() of one part of the canvas, drawn from full-scale pixels (render.ts renderRegion). */
async function frameRegion(project: string | undefined, tt: number, o: { out?: string; scale?: number; region?: unknown; guides?: boolean; signal?: AbortSignal }) {
  o.signal?.throwIfAborted();
  const p = openProject(project), tl = p.load();
  if (o.scale !== undefined) throw new M.EditError("region and scale cannot be combined", "bad_value", "a region is drawn from full-scale pixels and enlarged by itself (zoom in the result): leave scale out");
  const region = regionPx(o.region, tl.settings);
  p.requireValid(tl);
  const at = M.frameTime(tl, tt, "t");
  const out = outPath(p, o.out, `previews/frame-${tt.toFixed(2).padStart(7, "0")}s-r${region.join("-")}.jpg`);
  const { renderRegion } = await renderMod();
  const { data, width, height, zoom } = await renderRegion(await ready(p, tl, o.signal), at, region, stillFmt(out), !!o.guides, o.signal);
  await writeOut(p, out, data, o.signal);
  return { image: out, t: tt, bytes: data.length, region, width, height, zoom };
}

/** Where a top-level clip is placed at clip-local time tl, in project px: the x/y a first position keyframe takes, so adding it moves nothing
 *  (a clip placed by a position preset or a % has no px the page can compute: the box depends on the rendered size). */
export async function placedAt(project: string | undefined, id: string, tl: number) {
  const p = openProject(project), tl0 = p.load(), { Renderer } = await renderMod();
  const r = new Renderer(p.absolutized(tl0), 1); // full scale: the centre is exact to the project pixel
  try {
    const at = await r.placedCentre(id, Math.max(0, tl));
    if (!at) throw new M.EditError(`clip '${id}' is not drawn at ${tl} s of it`, "not_found", "pick a visual clip on a visible track, inside its length");
    return { revision: tl0.revision, x: +at[0].toFixed(1), y: +at[1].toFixed(1) };
  } finally { await r.close(); }
}

/** Where pinning clip `id` starts, at clip-local time tl: the shape it has on the frame now (corners, project px), and for a picture or footage drawn in
 *  another shape than its box the `size` that keeps it as drawn (a pinned clip lays its whole box, else its whole source, on the corners). */
export async function pinStart(project: string | undefined, id: string, tl: number) {
  const p = openProject(project), tl0 = p.load(), { Renderer } = await renderMod();
  p.requireValid(tl0);
  const r = new Renderer(p.absolutized(tl0), 1);
  try {
    const at = await r.placedShape(id, Math.max(0, tl));
    if (!at) throw new M.EditError(`clip '${id}' is not drawn at ${tl} s of it`, "not_found", "pick a visual clip on a visible track, inside its length");
    const round = (v: number) => Math.round(v * 100) / 100, corners = at.quad.map((q) => q.map(round));
    const c = M.findClip(tl0, id)[2], a = c.type === "video" || c.type === "image" ? tl0.assets[c.asset] : undefined;
    if (!a?.width || !a.height) return { revision: tl0.revision, corners };
    const s = tl0.settings, crop = c.crop ?? {};
    const own = c.size ? [M.parseLen(c.size[0], s.width), M.parseLen(c.size[1], s.height)]
      : [a.width * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), a.height * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0))];
    const same = Math.abs((own[0] / own[1]) / (at.box[0] / at.box[1]) - 1) < 0.005;
    return { revision: tl0.revision, corners, ...(!same && { size: at.box.map(round) }) };
  } finally { await r.close(); }
}

/** pin_to computed and applied as one saved change (the page's Follow; prepare.ts follow) */
export function follow(project: string | undefined, request: M.Dict, o: { progress?: (done: number, total: number) => void; signal?: AbortSignal; allowDownload?: readonly string[]; author?: string; revision: number | undefined }) {
  checkAuthor(o.author);
  return PREP.follow(openProject(project), request, o);
}

/** Objective exposure/colour check of the composited frame at t: waveform + vectorscope + histogram image and luma/chroma stats. */
export async function scopes(project: string | undefined, t: number | string, o: { out?: string; scale?: number; signal?: AbortSignal } = {}) {
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const tt = M.frameTime(tl, t, "t");
  const { renderFrame } = await renderMod();
  const out = outPath(p, o.out, `previews/scopes-${tt.toFixed(2).padStart(7, "0")}s.jpg`);
  refuseSource(p.root, tl, out);
  const { data: png } = await renderFrame(await ready(p, tl, o.signal), tt, scaleOf(o.scale, 0.5), "png");
  const res = { t: tt, ...(await frameScopes(png, out, p.root, o.signal)) };
  CACHE.capPreviews(p, out);
  return res;
}

export async function sheet(project: string | undefined, o: { times?: (number | string)[] | string; every?: number; count?: number; cols?: number; out?: string; tileWidth?: number; guides?: boolean; signal?: AbortSignal } = {}) {
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const T = M.totalDuration(M.resolve(tl));
  if (!(T > 0)) throw M.emptyTimeline("a sheet has no frames to show");
  const { signal, ...args } = o;
  M.refuseUnknown(Object.keys(args), ["times", "every", "count", "cols", "tileWidth", "guides", "out"], "sheet");
  if (o.guides !== undefined && typeof o.guides !== "boolean") throw new M.EditError("guides must be boolean", "bad_value");
  let ts: number[] | undefined;
  const millis = (t: number) => { const rounded = +t.toFixed(3); return rounded < T ? rounded : t; };
  inRange("every", o.every, 0, Infinity, { open: true });
  if (o.count !== undefined && !(Number.isInteger(o.count) && o.count >= 1 && o.count <= MAX_SHEET_TILES)) throw new M.EditError(`count must be a whole number from 1 to ${MAX_SHEET_TILES}, got ${JSON.stringify(o.count)}`, "bad_value");
  inRange("cols", o.cols, 1, MAX_SHEET_TILES, { whole: true });
  inRange("tile_width", o.tileWidth, ...TILE_WIDTH, { whole: true });
  if (o.times !== undefined) {
    const list = typeof o.times === "string" ? o.times.split(",") : o.times;
    if (!Array.isArray(list) || !list.length) throw new M.EditError("times needs a nonempty list", "bad_value");
    if (list.length > MAX_SHEET_TILES) throw new M.EditError(`times lists ${list.length} frames; a sheet holds at most ${MAX_SHEET_TILES}`, "bad_value", "split it into several sheets");
    ts = list.map((x) => M.parseTime(x));
    const bad = ts.filter((t) => !(t >= 0 && t < T));
    if (bad.length) throw M.outsideTimeline(tl, T, `times ${bad.join(", ")} ${bad.length > 1 ? "are" : "is"} outside the timeline (the duration is ${+T.toFixed(3)}s)`, "each time");
    ts.sort((a, b) => a - b);
  } else if (o.every) {
    ts = [];
    for (let t = 0; t < T && ts.length < MAX_SHEET_TILES; t += o.every) ts.push(millis(t));
  } else if (o.count) {
    const n = o.count;
    ts = Array.from({ length: n }, (_, i) => millis(T * (i + 0.5) / n));
  }
  const { contactSheet, planSheet } = await renderMod();
  const draw = await ready(p, tl, signal), tileW = o.tileWidth ?? 320, plan = await planSheet(draw, tileW, MAX_SHEET_TILES, ts, undefined, signal);
  const out = outPath(p, o.out, `previews/sheet-${Date.now()}.jpg`);
  const png = await contactSheet(draw, plan.times, o.cols ?? 4, tileW, !!o.guides, stillFmt(out), signal);
  await writeOut(p, out, png, signal);
  return { image: out, duration: T, ...plan, ...unsmoothed(draw) };
}

const inspectMod = async () => { await loadCanvas(); return import("./inspect.ts"); };
const composeMod = async () => { await loadCanvas(); return import("./compose.ts"); };

/** Audio as an image (waveform per track + rendered mix, ruler, clip boundaries, markers, optional spectrogram) + findings. */
export async function audioCheck(project: string | undefined, o: { source?: string; spectrogram?: boolean; start?: number | string; end?: number | string; width?: number; minSilence?: number; out?: string; signal?: AbortSignal } = {}) {
  const p = o.source ? null : openProject(project);
  const tl = p ? p.load() : null;
  if (p && tl) p.requireValid(tl);
  await loadCanvas();
  const { inspectAudio } = await import("./inspect-audio.ts");
  const { sound, release } = p && tl ? await withHashes(() => { const sound = attachStems(p.absolutized(tl), p.root); return { sound, release: holdPrepared(sound) }; }, o.signal) : { sound: null, release: () => {} };
  try {
    const res = await inspectAudio(sound, {
      source: o.source ? presolve(o.source) : undefined, spectrogram: o.spectrogram, width: o.width, minSilence: o.minSilence, signal: o.signal,
      start: o.start !== undefined ? M.parseTime(o.start) : undefined, end: o.end !== undefined ? M.parseTime(o.end) : undefined });
    const out = o.out ? given(o.out) : p ? join(p.root, `previews/audio-${Date.now()}.png`) : presolve(`${o.source}.audio.png`);
    await writeOut(p, out, res.image, o.signal);
    const { image, ...rest } = res;
    return { image: out, ...rest };
  } finally { release(); }
}

/** Dense frame strips: one row per transition (default) or per given window, so motion can be judged from stills. */
export async function motion(project: string | undefined, o: { start?: number | string; end?: number | string; frames?: number; pad?: number; out?: string; tileWidth?: number; signal?: AbortSignal } = {}) {
  inRange("frames", o.frames, ...MOTION_FRAMES, { whole: true });
  inRange("pad", o.pad, 0);
  inRange("tile_width", o.tileWidth, ...TILE_WIDTH, { whole: true });
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const { motionStrips, transitionWindows } = await inspectMod();
  const at = await ready(p, M.resolve(tl), o.signal);
  const windows = o.start !== undefined || o.end !== undefined
    ? [{ label: "range", start: M.parseTime(o.start ?? 0), end: o.end !== undefined ? M.parseTime(o.end) : M.totalDuration(at) }]
    : transitionWindows(at, o.pad ?? 0.15);
  const r = await motionStrips(at, windows, { frames: o.frames, tileWidth: o.tileWidth, signal: o.signal });
  const base = outPath(p, o.out, `previews/motion-${Date.now()}.jpg`);
  const images: string[] = [];
  for (const [i, buf] of r.images.entries()) {
    const f = i ? base.replace(/(\.[^.]+)?$/, `-${i + 1}$1`) : base;
    await writeOut(p, f, buf, o.signal);
    images.push(f);
  }
  return { images, strips: r.strips, ...unsmoothed(at) };
}

/** Editorial lint with times: unsafe/short text, text over faces, shot lengths, off-beat cuts, black frames + validation warnings. */
export async function review(project: string | undefined, o: { beats?: number[] | string; minShot?: number; maxShot?: number; cps?: number; black?: boolean; loop?: boolean; signal?: AbortSignal; progress?: (done: number, total: number) => void } = {}) {
  inRange("min_shot", o.minShot, 0);
  inRange("max_shot", o.maxShot, 0, Infinity, { open: true });
  inRange("cps", o.cps, 0, Infinity, { open: true });
  const p = openProject(project);
  const tl = p.load();
  await loadForText(tl);
  const issues = p.validate(tl);
  p.requireValid(tl);
  const { review: rv } = await inspectMod();
  const beats = typeof o.beats === "string" && o.beats !== "music" ? o.beats.split(",").map((x) => M.parseTime(x)) : o.beats as number[] | "music" | undefined;
  const { loop_points: points, ...res } = await rv(await ready(p, M.resolve(tl), o.signal), p.root, { ...o, beats, issues });
  // revision: of the timeline the findings were computed from. Each loop point's two frames are written where the other pictures go
  if (!points) return { revision: tl.revision, ...res };
  const loop_points: (Omit<(typeof points)[number], "image"> & { image?: string })[] = [];
  for (const [i, { image, ...point }] of points.entries()) {
    if (!image) { loop_points.push(point); continue; }
    const out = join(p.root, "previews", `loop-r${tl.revision}${point.id ? "-clip" + (i + 1) : ""}.jpg`);
    await writeOut(p, out, image, o.signal);
    loop_points.push({ ...point, image: out });
  }
  return { revision: tl.revision, ...res, loop_points };
}

/** The frame at t of the project with `ops` applied (JPEG, half size), without saving them: what a batch will look like before it is applied. */
export async function opsFrame(project: string | undefined, ops: M.Dict[], t: number, o: { revision: number; signal?: AbortSignal }): Promise<Buffer> {
  const p = openProject(project);
  const next = (await rounds(p.root, ops, { dryRun: true, revision: o.revision, signal: o.signal })).next;
  const f = await stateFrame(project, next, t, 0.5, o.signal);
  if ("error" in f) throw new M.EditError(f.error, "no_preview");
  return f.data;
}

/** Where a screen recording clip is worth zooming in (zoom-suggest.ts): reads its source (cached) and changes nothing. Each suggestion carries the
 *  add_zoom that makes it; applying several in one batch is one undo step. */
export async function suggestZooms(project: string | undefined, id: string, signal?: AbortSignal) {
  if (typeof id !== "string" || !id) throw new M.EditError("suggest_zooms needs a clip id", "missing_arg", "pass the id of a video clip (see the project info)");
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const { suggestZooms: suggest } = await import("./zoom-suggest.ts");
  return suggest(p, M.resolve(M.clone(tl)), id, signal);
}

/** Where each text and captions clip can sit (compose.ts): clear of the subject (cached subject analyses only; nothing runs), of the protected regions and
 *  the app UI, readable on the picture, one place per clip. Writes nothing to the timeline: ops is the batch to apply (apply_ops, one undo step) at revision.
 *  preview: a before | after picture (safe-area guides) at the middle of each clip it moves, in previews/ or under out (a folder). */
export async function suggestLayout(project: string | undefined, o: { ids?: string[]; protect?: { region: [number, number, number, number]; start?: number; end?: number }[]; preview?: boolean; out?: string; signal?: AbortSignal } = {}) {
  if (o.ids !== undefined && (!Array.isArray(o.ids) || !o.ids.every((x) => typeof x === "string"))) throw new M.EditError("ids must be a list of clip ids", "bad_value");
  if (o.protect !== undefined && !Array.isArray(o.protect)) throw new M.EditError("protect must be a list of {region: [x, y, w, h], start?, end?}", "bad_value");
  const p = openProject(project);
  const tl = p.load();
  await loadForText(tl);
  p.requireValid(tl);
  const { suggestLayout: plan, beforeAfter } = await composeMod();
  const res = await plan(await ready(p, M.resolve(M.clone(tl)), o.signal), p.root, { ids: o.ids, protect: o.protect, signal: o.signal });
  const previews: { id: string; t: number; image: string }[] = [];
  if (o.preview && res.ops.length) {
    const next = (await rounds(p.root, res.ops, { dryRun: true, revision: tl.revision, signal: o.signal })).next;
    const dir = o.out ? given(o.out) : join(p.root, "previews");
    for (const c of res.clips.filter((x) => x.status === "move")) {
      await turn(o.signal); // two frames are drawn and encoded without a pause of their own
      const t = +((c.t + c.end) / 2).toFixed(3), out = join(dir, `layout-${c.id}-${t.toFixed(2)}s.jpg`);
      await writeOut(p, out, await beforeAfter(await ready(p, tl, o.signal), await ready(p, next, o.signal), t, Math.min(0.5, 540 / tl.settings.width)), o.signal);
      previews.push({ id: c.id, t, image: out });
    }
  }
  const moving = res.clips.filter((c) => c.status === "move").length, nofit = res.clips.filter((c) => c.status === "no_fit").length;
  return { revision: tl.revision, ...res, ...(previews.length && { previews }),
    next: res.ops.length ? `apply_ops ops (one undo step) with revision ${tl.revision}; ${moving} clip(s) move${nofit ? `, ${nofit} have no better place (see reason/hint)` : ""}`
      : nofit ? "nothing moves: see each no_fit clip's reason and hint" : "nothing to change" };
}

/** A portable copy: a new project folder with the current timeline and every file it needs under relative paths (portable.ts). */
export async function packageProject(project: string | undefined, o: { out: string; revision?: number; includeUnused?: boolean; signal?: AbortSignal; progress?: (done: number, total: number) => void }) {
  if (typeof o.out !== "string" || !o.out.trim()) throw new M.EditError("package needs the new folder to write", "bad_value", "e.g. /path/to/My Project (portable)");
  const p = openProject(project);
  const { packageProject: pack } = await import("./portable.ts");
  return { ok: true, project: p.root, ...(await pack(p, { ...o, out: given(o.out) })) };
}

/** Hand the edit to a human editor: FCPXML (Final Cut Pro) or OpenTimelineIO (DaVinci Resolve, Premiere, Avid...). */
/** bake: render what the format cannot carry into media files beside the project file (export-bake.ts); dryRun then lists them, with their size and time. */
export async function exportTimeline(project: string | undefined, o: { format?: string; out?: string; bake?: boolean; dryRun?: boolean; progress?: (done: number, total: number) => void; signal?: AbortSignal } = {}) {
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const ext = o.out ? extname(o.out).toLowerCase() : "";
  // an explicit format is the caller's word whatever the file is called; the extension alone must name one (no silent fcpxml)
  const format = (o.format ?? (o.out ? FMT.formatOfExt(FMT.INTERCHANGE_FORMATS, ext) : "fcpxml") ?? "").toLowerCase() as FMT.InterchangeFormat;
  if (!own(FMT.INTERCHANGE_FORMATS, format)) throw new M.EditError(`unknown interchange format '${o.format ?? (ext || o.out)}'`, "bad_format", `use ${FMT.interchangeDoc(" or ")}, or pass format ${FMT.INTERCHANGE_NAMES.join("|")} with the output`);
  if (o.dryRun && !o.bake) throw new M.EditError("dry_run is for a baking export: without bake nothing is rendered", "bad_value", "pass bake=true, or drop dry_run");
  const out = o.out ? given(o.out) : p.defaultOutput(FMT.INTERCHANGE_FORMATS[format].ext);
  let release = () => {};
  try {
    if (o.bake) { // the mattes, stems and smooth frames a render needs, held while the files are drawn
      const held = await withHashes(() => { const draw = attachPrepared(p.absolutized(M.resolve(M.clone(tl))), p.root, true); return { draw, release: holdPrepared(draw) }; }, o.signal);
      release = held.release;
      const { exportBaked } = await import("./export-bake.ts");
      return await exportBaked(held.draw, format, out, p.root, { dryRun: o.dryRun, progress: o.progress, signal: o.signal });
    }
    const { exportTimeline: ex } = await import("./export.ts");
    return await ex(p.absolutized(M.resolve(tl)), format, out, p.root, o.signal);
  } finally { release(); if (!o.out) p.releaseOutput(out); }
}

/** Write the captions clips (timeline times, the pages the renderer shows) as .srt or .vtt. ids limits it to some clips. */
export async function exportCaptions(project: string | undefined, o: { out?: string; format?: string; ids?: string[]; signal?: AbortSignal } = {}) {
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const ext = o.out ? extname(o.out).toLowerCase() : "";
  // an explicit format is the caller's word and names the content whatever the file is called; the extension alone must be one we know
  const format = (o.format ?? (o.out ? FMT.formatOfExt(FMT.SUB_FORMATS, ext) : "srt") ?? "").toLowerCase() as FMT.SubFormat;
  if (!own(FMT.SUB_FORMATS, format)) throw new M.EditError(`unknown subtitle format '${o.format ?? (ext || o.out)}'`, "bad_format", `use ${FMT.extsOf(FMT.SUB_FORMATS, " or ")}, or pass format ${FMT.SUB_NAMES.join("|")} with the output`);
  const cues = SUB.captionCues(p.absolutized(M.resolve(tl)), o.ids);
  if (!cues.length) throw new M.EditError(o.ids ? `no caption cues in ${o.ids.join(", ")}` : "the timeline has no captions clips", "empty", "add captions first: add_captions words=[...] | srt=... | transcribe=...");
  const out = o.out ? presolve(o.out) : p.defaultOutput(FMT.SUB_FORMATS[format].ext);
  try {
    refuseSource(p.root, tl, out);
    await writeFileWhenFree(out, SUB.formatCues(cues, format), p.root, o.signal);
  } finally { if (!o.out) p.releaseOutput(out); }
  return { output: out, format, cues: cues.length, duration: +cues[cues.length - 1].end.toFixed(3), clips: [...new Set(cues.map((q) => q.clip))] };
}

/** .png / .webp: one frame at `start`; alpha follows encode.ts isTransparent / flattenIfOpaque, as video does (on with a transparent background, off composites on black). webp is lossless at quality=high. */
async function renderStill(project: string | undefined, out: string, o: { start?: number | string; end?: number | string; scale?: number; quality?: string; draft?: boolean; codec?: string; alpha?: boolean; subtitles?: boolean; signal?: AbortSignal }) {
  o.signal?.throwIfAborted();
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  const ext = extname(out).toLowerCase();
  if (o.codec && o.codec.toLowerCase() !== "auto") throw new M.EditError(`codec '${o.codec}' doesn't apply to ${ext}`, "bad_codec", "omit codec for a still image, or render a video");
  if (o.end !== undefined) throw new M.EditError(`end doesn't apply to ${ext}: a still renders one frame at start`, "bad_value", "omit end, or render a video");
  if (o.subtitles) throw new M.EditError(`subtitles don't apply to ${ext}`, "bad_value", `omit subtitles, or render ${FMT.SUBTITLED.join("/")}`);
  const t = M.frameTime(tl, o.start ?? 0, "start");
  let scale = scaleOf(o.scale, 1), quality = o.quality ?? "standard";
  if (o.draft) { scale = Math.min(scale, 0.5); quality = "draft"; }
  const at = await ready(p, tl, o.signal);
  const { renderFrame } = await renderMod();
  const { ALPHA_ON_OPAQUE, isTransparent, flattenIfOpaque } = await import("./encode.ts");
  const transparent = isTransparent(tl);
  const alpha = o.alpha ?? transparent;
  const img = await renderFrame(flattenIfOpaque(at, alpha), t, scale, ext === ".png" ? "png" : quality === "high" ? "webp_lossless" : "webp");
  o.signal?.throwIfAborted();
  await writeOut(p, out, img.data, o.signal);
  const warnings = [...(alpha && !transparent ? [ALPHA_ON_OPAQUE] : []), ...M.colourWarnings(tl)];
  return { output: out, t, width: img.width, height: img.height, alpha, bytes: img.data.length, ...(warnings.length ? { warnings } : {}) };
}

export async function render(project: string | undefined, o: {
  out?: string; start?: number | string; end?: number | string; scale?: number; quality?: string; draft?: boolean;
  sheet?: boolean; workers?: number; fast?: boolean; codec?: string; alpha?: boolean; subtitles?: boolean; progress?: (d: number, n: number) => void;
  /** the UI's quick Play: a draft .mp4 that plays while it is written, its sound mixed bounded to the range with no loudness master, and no QA (encode.ts RenderOpts.preview) */
  preview?: boolean; onPart?: (part: string) => void;
  /** the saved timeline to draw, when the caller named its output from one it already read (the UI's Play: its file name holds that snapshot): not read again, so a commit between the two reads cannot put another revision's picture under that name */
  timeline?: M.Timeline;
  /** abort the render (MCP shutdown): children are stopped, temp files removed, the call rejects with signal.reason */
  signal?: AbortSignal;
} = {}) {
  if (o.quality !== undefined && !own(FMT.QUALITY, o.quality))
    throw new M.EditError(`unknown quality '${o.quality}'`, "bad_value", `quality is one of ${FMT.QUALITIES.join(", ")}`);
  const ext = o.out ? extname(o.out).toLowerCase() : "";
  if (FMT.formatOfExt(FMT.INTERCHANGE_FORMATS, ext)) return exportTimeline(project, { out: o.out, signal: o.signal });
  if (FMT.formatOfExt(FMT.SUB_FORMATS, ext)) return exportCaptions(project, { out: o.out, signal: o.signal });
  if (o.out && FMT.STILL_FORMATS.includes(ext)) return renderStill(project, given(o.out), o);
  const p = openProject(project);
  CACHE.sweepStale(p);
  const tl = o.timeline ?? p.load();
  p.requireValid(tl);
  let scale = scaleOf(o.scale, 1), quality = o.quality ?? "standard";
  if (o.draft) { scale = Math.min(scale, 0.5); quality = "draft"; }
  const out = o.out ? given(o.out) : p.defaultOutput(".mp4", o.draft ? "draft" : "");
  let release = () => {};
  try {
    const start = M.parseTime(o.start ?? 0);
    let cues: SUB.Cue[] = [];
    if (o.subtitles) { // checked before rendering: wrong container or no captions fails fast
      SUB.embedCodec(out);
      cues = SUB.captionCues(p.absolutized(M.resolve(M.clone(tl))));
      if (!cues.length) throw new M.EditError("subtitles=true but the timeline has no captions clips", "empty", "add captions first, or drop subtitles");
    }
    const { contactSheet, draftSheet, planSheet } = await renderMod();
    const { renderVideo } = await import("./encode.ts");
    // audio-only outputs mix sound only: no mattes or reframe/track keyframes needed, only the stems of separate_audio clips
    const audio = !!FMT.AUDIO_FORMATS[extname(out).toLowerCase()];
    const held = await withHashes(() => { const draw = audio ? attachStems(p.absolutized(tl), p.root) : drawable(p, tl, !o.preview); return { draw, release: holdPrepared(draw) }; }, o.signal);
    const draw = held.draw;
    release = held.release; // until the contact sheet is drawn
    const res: M.Dict = await renderVideo(draw, p.root, out, {
      start, end: o.end !== undefined ? M.parseTime(o.end) : undefined, scale, quality, workers: o.workers,
      hwEncode: o.fast ?? !!o.draft, fontDirs: [join(p.root, "fonts")], progress: o.progress, codec: o.codec as any, alpha: o.alpha, signal: o.signal,
      preview: o.preview, onPart: o.onPart,
    });
    // The output is committed. A cancel during the subtitle mux rejects (the output stays, without its subtitle stream); after it, the contact sheet
    // and the loudness pass are skipped once the signal is aborted, and the result says so, so the render is done.
    if (res.audio_only) return res;
    if (o.subtitles) {
      const [t0, t1] = res.range as [number, number];
      const inRange = SUB.cuesInRange(cues, t0, t1);
      try { await SUB.embedSubtitles(out, inRange, p.root, o.signal); }
      catch (e) { throw e instanceof M.EditError && e.code === "aborted" ? new M.EditError(e.message, "aborted", `the output was written without its subtitle stream: ${out}`) : e; }
      res.subtitles = { cues: inRange.length, codec: SUB.embedCodec(out) };
    }
    const qa = (async () => {
      Object.assign(res, unsmoothed(draw)); // only a preview gets here with frames missing
      if (res.codec === "gif" || o.preview) return; // a gif is made at 15 fps and 540 px at most on purpose: nothing to compare; a preview is watched, not delivered
      try {
        o.signal?.throwIfAborted();
        res.qa = await AN.outputQa(out, { duration: res.duration, width: res.width, height: res.height, fps: res.fps, has_audio: res.has_audio }, seenVideo(M.resolve(M.clone(tl))), start, o.signal);
      } catch (e: any) { res.qa_error = o.signal?.aborted ? "skipped: cancelled after the output was written" : `skipped: ${e?.message ?? e}`; } // the output is written: a QA failure never fails the render
    })();
    if (!o.draft) await qa;
    FB.recordEvent({ type: "render", speed_x: res.speed_x, frames: res.frames, width: res.width, height: res.height, workers: res.workers,
      encoder: res.encoder, seconds: res.render_seconds, layers: tl.tracks.reduce((n, t) => n + t.clips.length, 0),
      effects: tl.tracks.some((t) => t.clips.some((c) => c.effects?.length || c.mask || c.fit === "blur")) } satisfies FB.RenderEvent);
    if (o.sheet !== false && res.codec !== "gif") {
      const skipped = "skipped: cancelled after the output was written";
      const loud = res.has_audio && !o.signal?.aborted ? AN.loudness(out, o.signal) : undefined;
      loud?.catch(() => {}); // an abort rejects it while the contact sheet is still being drawn; the await below reports it
      try {
        o.signal?.throwIfAborted();
        const ts = Array.from({ length: 8 }, (_, i) => +(start + (res.duration * (i + 0.5)) / 8).toFixed(3));
        const draft = !!o.draft && !res.alpha;
        // Draft decoding and the tile map both snap these requests to encoded frame starts.
        const plan = await planSheet(draw, 300, MAX_SHEET_TILES, ts, { start, end: res.range[1], frames: res.frames, scale: draft ? scale : undefined }, o.signal);
        const png = draft
          ? await draftSheet(tl, out, ts, start, res.frames, res.fps, o.signal)
          : await contactSheet(draw, plan.times, 4, 300, false, "jpeg", o.signal);
        o.signal?.throwIfAborted();
        const sp = join(p.root, "previews", `render-${basename(out, extname(out))}-${Date.now()}.sheet.jpg`);
        await writeFileWhenFree(sp, png, p.root, o.signal); // capped below together with the output, so neither evicts the other
        res.contact_sheet = sp;
        res.tiles = plan.tiles;
        res.uncovered = plan.uncovered;
      } catch (e: any) { res.contact_sheet_error = o.signal?.aborted ? skipped : e.message; }
      await qa;
      if (loud) {
        try { res.loudness = await loud; } catch (e) { if (!o.signal?.aborted) throw e; res.loudness_error = skipped; }
      } else if (res.has_audio) res.loudness_error = skipped;
    }
    await qa;
    CACHE.capPreviews(p, out, ...(res.contact_sheet ? [res.contact_sheet as string] : [])); // UI play drafts are rendered into previews/
    return res;
  } finally { release(); if (!o.out) p.releaseOutput(out); }
}

/** author: who undoes or redoes (required, like apply's): each moved entry is reported as {label, author, movedBy} with its own author and this one as movedBy. */
/** revision: the one the caller saw, required (missing_revision) unless project.json is damaged: then undo (not redo) restores the last good version and needs none. */
export const undo = async (project: string | undefined, steps: number, revision: number | undefined, author?: string, signal?: AbortSignal) => { const r = await openProject(project).undo(steps, revision, author, signal); return { undone: r.entries, requested: r.requested, done: r.done, revision: r.revision, duration: M.totalDuration(M.resolve(r.state)), ...historyDropped(r.dropped) }; };
export const redo = async (project: string | undefined, steps: number, revision: number | undefined, author?: string, signal?: AbortSignal) => { const r = await openProject(project).redo(steps, revision, author, signal); return { redone: r.entries, requested: r.requested, done: r.done, revision: r.revision, duration: M.totalDuration(M.resolve(r.state)), ...historyDropped(r.dropped) }; };
export const history = (project?: string) => openProject(project).history();
/** What one history entry changed (changes.ts), with the revision and duration of the states on each side: the page's activity list opens one entry at a time */
export const change = async (project: string | undefined, stack: "undo" | "redo", revision: number) => {
  const { entry, before, after } = await openProject(project).change(stack, revision);
  const side = (tl: M.Timeline) => ({ revision: tl.revision, duration: +M.totalDuration(M.resolve(M.clone(tl))).toFixed(3) });
  return { entry, stack, before: side(before), after: side(after), ...diffTimelines(before, after) };
};
export const probe = (path: string) => probeMedia(presolve(path));
export const fonts = async (q = "", limit = 60) => { await loadCanvas(); return { fonts: listFonts(q, limit) }; };
export const voices = async (lang?: string, signal?: AbortSignal) => { const r = await AN.ttsVoices(signal); return { ...r, voices: r.voices.filter((v) => !lang || v.lang.toLowerCase().startsWith(lang.toLowerCase())) }; };

export function capabilities() {
  const pick = (t: Record<string, { doc: string }>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.doc]));
  return {
    clip_types: M.CLIP_TYPES, enter_exit_animations: M.ENTER_EXIT, transitions: M.TRANSITIONS, motions: M.MOTIONS, easings: M.EASINGS,
    effects: M.EFFECTS, filters: M.FILTERS, looks: Object.keys(LOOKS), masks: M.MASKS, shapes: M.SHAPES, blend_modes: M.BLENDS,
    fit_modes: M.FITS, positions: M.POSITIONS, caption_styles: M.CAPTION_STYLES, animatable: M.ANIMATABLE,
    text_presets: pick(TEXT_PRESETS), caption_presets: pick(CAPTION_PRESETS),
    templates: Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { doc: v.doc, args: v.args }])),
    compositions: Object.fromEntries(Object.entries(COMPOSITIONS).map(([k, v]) => [k, { doc: v.doc, track: v.track, duration: v.duration, params: v.params }])),
    directions: Object.fromEntries(Object.entries(DIRECTIONS).map(([k, v]) => [k, v])),
    canvas_presets: Object.fromEntries(Object.entries(M.PRESETS).map(([k, [w, h]]) => [k, `${w}x${h}`])),
    output_formats: [...FMT.videoFormatsList(), FMT.GIF,
      `${Object.keys(FMT.AUDIO_FORMATS).join("/")} (audio only)`,
      `${FMT.STILL_FORMATS.join(" / ")} (one still frame at start; alpha kept with a transparent background; webp lossless at quality=high; no end, sheet or loudness)`, ...FMT.INTERCHANGE_NAMES.map((k) => `${FMT.INTERCHANGE_FORMATS[k].ext} (${FMT.INTERCHANGE_FORMATS[k].doc} project)`)],
    render_codecs: FMT.CODEC_NAMES,
    subtitle_formats: [`${FMT.extsOf(FMT.SUB_FORMATS, " / ")} (export_captions)`, `render subtitles=true: soft track in ${FMT.subtitlesDoc()}`],
    audio_fx: { ...AFX.AUDIO_FX_DOC, eq_presets: AFX.EQ_PRESETS, eq_bands: Object.fromEntries(Object.entries(AFX.EQ_BANDS).map(([k, v]) => [k, v.doc])), compressor_presets: AFX.COMPRESSORS },
    matte_models: M.MATTE_MODELS.map((name) => ({ name, approx_mb: M.MATTE_MB[name], cached: modelCached(name), ...(M.MATTE_PINS[name].licence && { licence: M.MATTE_PINS[name].licence }) })),
    engines: { transcribe: AN.transcribeEngine(), tts: AN.ttsProviders(), vision: visionEngine() },
    ops: Object.keys(OPS),
  };
}
export const schema = (type?: string) => M.schemaDoc(type);
export const opsDoc = (lookup?: { names?: string[]; search?: string }) => opsDocs(lookup);
/** start/end: the stretch of the media to transcribe (seconds or mm:ss), like a render range: start defaults to 0, end to the media's end. */
async function transcribe(p: string, language?: string, model?: string, start?: number | string, end?: number | string, signal?: AbortSignal) {
  const range = start === undefined && end === undefined ? undefined : [start === undefined ? 0 : M.parseTime(start, "start"), end === undefined ? undefined : M.parseTime(end, "end")] as [number, number | undefined];
  return AN.transcribe(presolve(p), language, model, range, signal);
}
/** Speech into a file. The output is judged as a render's is: it may not replace the project's own files. A project is used when named or found, not required. */
async function tts(text: string | undefined, out: string | undefined, voice?: string, rate?: number, project?: string, signal?: AbortSignal) {
  if (!out) throw new M.EditError("tts needs an output path", "missing_input", "-o out.wav (CLI) / output=out.wav (MCP)");
  let p: Project | null = null;
  try { p = openProject(project); } catch (e: any) { if (e.code !== "no_project" || project || process.env.AGENTCUT_PROJECT) throw e; }
  const path = presolve(out);
  if (p) refuseSource(p.root, p.load(), path);
  return AN.tts(text, path, voice, rate, p?.root, signal);
}
/** A sound effect into a WAV file, to hear it before add_sound_effect puts it on the timeline. The output is judged as tts's is. */
export async function soundEffect(a: { kind?: unknown; duration?: unknown; variation?: unknown; pitch?: unknown }, out: string | undefined, project?: string, signal?: AbortSignal) {
  if (!out) throw new M.EditError("sfx needs an output path", "missing_input", "-o out.wav");
  const { kind, duration, variation, pitch } = sfxRequest(a);
  let p: Project | null = null;
  try { p = openProject(project); } catch (e: any) { if (e.code !== "no_project" || project || process.env.AGENTCUT_PROJECT) throw e; }
  const path = presolve(out);
  if (p) refuseSource(p.root, p.load(), path);
  await writeFileWhenFree(path, sfxWav(kind, duration, variation, pitch), p?.root, signal);
  return { path, kind, duration, variation, pitch, lands_at: sfxLead(kind, duration) };
}
/** A beats result cut to its first `max` beats for display, flagged truncated; `count` keeps the analysed number (ops.ts beatsFile refuses a cut list by it).
 *  Each surface picks the size: the CLI prints 64 unless --full (its output is piped to a beats.json), MCP returns max_beats (128 unless given). */
export function cutBeats<T extends { beats: number[] }>(r: T, max: number): T & { truncated?: true } {
  return r.beats.length > max ? { ...r, beats: r.beats.slice(0, max), truncated: true } : r;
}
/** The person's own sound folders (soundbank.ts): the list is theirs, for every project; find searches the measured catalogue. */
export const sounds = { folders: () => ({ folders: BANK.soundFolders() }), add: async (path: unknown) => ({ folders: await BANK.addSoundFolder(path) }), remove: async (path: unknown) => ({ folders: await BANK.removeSoundFolder(path) }), find: BANK.searchSounds, byId: BANK.soundById };

export const analyze = { beats: (p: string, signal?: AbortSignal) => AN.cachedBeats(presolve(p), signal), scenes: (p: string, th?: number, signal?: AbortSignal) => AN.scenes(presolve(p), th, signal), silence: (p: string, n?: number, m?: number, signal?: AbortSignal) => AN.silence(presolve(p), n, m, signal), loudness: async (p: string, signal?: AbortSignal) => { const file = presolve(p), info = await probeMedia(file); if (!info.has_audio && info.kind !== "audio") throw new M.EditError("file has no audio", "no_audio"); return AN.loudness(file, signal); }, transcribe, tts,
  subject: async (p: string, fps?: number, allowDownload?: boolean, project?: string, signal?: AbortSignal) => { const f = presolve(p), a = (await probeMedia(f)); if (a.kind !== "video" && a.kind !== "image") throw new M.EditError(`${p} is not a video or image`, "bad_media"); return analyzeSubject(f, { still: a.kind === "image", fps, duration: a.duration, container_start: a.container_start, pre: a.kind === "image" ? undefined : preRoll(a, a.fps), video_start: a.video_start, srcW: a.width, srcH: a.height, group: a.stream_group, root: project === undefined ? undefined : openProject(project).root }, allowDownload, signal); } };

export const feedback = {
  add: (a: M.Dict, signal?: AbortSignal) => FB.addNote(a as any, signal),
  list: (status = "open", kind?: string) => ({ notes: FB.listNotes({ status, kind }) }),
  summary: (sinceDays?: number, limit?: number, signal?: AbortSignal) => FB.summary({ sinceDays, limit, signal }),
  report: async (out?: string, sinceDays?: number, signal?: AbortSignal) => {
    const md = FB.summaryMarkdown(await FB.summary({ sinceDays, signal }));
    if (out) { await writeFileWhenFree(presolve(out), md, undefined, signal); return { report: presolve(out) }; }
    return { markdown: md };
  },
  resolve: (id: string, status?: "resolved" | "wontfix" | "open", note?: string, signal?: AbortSignal) => FB.resolveNote(id, status, note, signal),
};

/** Compute the derived assets the timeline needs (mattes, vision analyses) and apply the pending vision requests. Slow:
 *  MCP runs it as a background job (render_status); preview/render fail with not_prepared until it ran. */
/** allowDownload: true, or the models the person agreed to download (any other missing one is model_not_cached) */
export const prepare = (project?: string, o: { progress?: (done: number, total: number, download?: PREP.DownloadProgress) => void; signal?: AbortSignal; allowDownload?: boolean | readonly string[]; author?: string } = {}) => {
  checkAuthor(o.author); // before the sweep and any computing: a call with no identity does nothing
  const p = openProject(project);
  CACHE.sweepStale(p);
  return PREP.prepare(p, o).then(({ dropped, ...r }) => ({ ...r, ...historyDropped(dropped) }));
};
export const prepareStatus = async (project?: string, signal?: AbortSignal) => PREP.prepareStatus(openProject(project), signal);
/** What an import of many files would do: every file under `paths` (files and folders). Writes nothing. */
export async function importPlan(project: string | undefined, o: { paths: string[]; signal?: AbortSignal }) {
  const p = openProject(project);
  // the revision is read before the plan reads the project: one saved while files are hashed makes an import on it a conflict
  return { project: p.root, revision: p.load().revision, ...(await ING.planLocal(p, o.paths, o.signal)) };
}

/** The planned import: the files chosen (`select`, names from the plan; default every new one) are probed a few at a time, then imported in one batch at
 *  `revision` (one undo step). A file that fails to probe is reported and left out; the others are imported. copy: files are copied into media/ (never over
 *  another file). Asking for a file the plan does not offer to import is bad_value. */
export async function importFiles(project: string | undefined, o: { paths: string[]; select?: string[]; copy?: boolean; revision: number | undefined; author: string;
  signal?: AbortSignal; progress?: (done: number, total: number) => void }) {
  checkAuthor(o.author); requireRevision(o.revision);
  const p = openProject(project);
  p.checkRevision(o.revision, p.load().revision); // before any probe: an import on a stale view does nothing
  const items = (await ING.planLocal(p, o.paths, o.signal)).items, offered = items.filter((i) => i.status === "new");
  if (o.select !== undefined) {
    if (!Array.isArray(o.select) || o.select.some((s) => typeof s !== "string")) throw new M.EditError("select must be a list of names from the plan", "bad_value");
    const bad = o.select.filter((s) => !offered.some((i) => i.name === s || i.source === s));
    if (bad.length) throw new M.EditError(`not files this import offers: ${bad.slice(0, 5).map((s) => JSON.stringify(s)).join(", ")}${bad.length > 5 ? ` and ${bad.length - 5} more` : ""}`, "bad_value",
      "select names (or sources) the plan lists as new (import_plan); files already in the project, duplicates and unsupported files are not imported");
  }
  const want = new Set(o.select ?? offered.map((i) => i.source)), picked = (i: ING.PlanItem) => want.has(i.name) || want.has(i.source), chosen = offered.filter(picked);
  for (const i of offered) if (!picked(i)) { i.status = "skipped"; i.reason = "not selected"; }
  let done = 0;
  const look = makeLimiter(4); // probes four at a time; each failure stays with its file
  // every file settles before the call ends: a cancel returns only once no probe of it is still running
  await Promise.allSettled(chosen.map(async (i) => {
    try { await look(() => { o.signal?.throwIfAborted(); return probeMedia(i.source); }); }
    catch (e: any) { if (o.signal?.aborted) throw o.signal.reason; i.status = "failed"; i.reason = e?.message ?? String(e); }
    finally { o.progress?.(++done, chosen.length); }
  }));
  o.signal?.throwIfAborted();
  const go = chosen.filter((i) => i.status === "new");
  let r: M.Dict | undefined;
  if (go.length) {
    r = await apply(p.root, go.map((i) => ({ op: "import_media", path: i.source, ...(o.copy ? { copy: true } : {}) })),
      { revision: o.revision, author: o.author, signal: o.signal, label: `import ${go.length} file${go.length > 1 ? "s" : ""}` });
    go.forEach((i, k) => { i.status = "imported"; i.asset = r!.results[k].asset; });
  }
  return { ok: true, project: p.root, revision: r?.revision ?? o.revision, imported: go.length, items, counts: ING.counts(items), ...(r?.history_dropped ? { history_dropped: r.history_dropped, history_hint: r.history_hint } : {}) };
}

/** The words of a video/audio clip's file with their place in the transcript and on the timeline, and the takes said again (ops-words.ts): what cut_words takes.
 *  Transcribes and saves the transcript when none is saved; the timeline is not changed. */
export async function words(project: string | undefined, id: string, signal?: AbortSignal) {
  const { p, tl, abs, said, speech } = await heardClip(project, id, "words", signal);
  return { project: p.root, revision: tl.revision, language: said.language, transcript: transcriptToken(p.root, abs, said.words), ...listWords(tl, id, said.words, speech, said.language) };
}

/** The filler words, long silences and takes said again of a video/audio clip, as one list of cuts (rough-cut.ts): what op rough_cut takes. Transcribes and saves
 *  the transcript when none is saved; the timeline is not changed. */
export async function suggestCuts(project: string | undefined, id: string, args: { min_silence?: unknown; keep_silence?: unknown; fillers?: unknown } = {}, signal?: AbortSignal) {
  const o = roughOptions(args); // refused before anything is transcribed
  const { p, tl, abs, said, speech } = await heardClip(project, id, "suggest_cuts", signal);
  return { project: p.root, revision: tl.revision, language: said.language, min_silence: o.minSilence, keep_silence: o.keepSilence,
    ...listCuts(tl, id, transcriptToken(p.root, abs, said.words), said.words, speech, said.language, o) };
}

/** The clip a read of its speech is about, with its file's words and measured sound; refused before anything is transcribed. */
async function heardClip(project: string | undefined, id: string, what: string, signal?: AbortSignal) {
  const p = openProject(project);
  const tl = p.load();
  p.requireValid(tl);
  M.resolve(tl);
  const { c } = wordClip(tl, id, what);
  const abs = p.abs(tl.assets[c.asset!].path);
  if (c.type === "video" && !(await probeMedia(abs)).has_audio) throw new M.EditError(`'${id}' plays a file with no sound, so it has no words`, "no_audio", "pick a clip whose file has sound, e.g. the one its audio came from");
  const said = await MOM.wordsFor(p, abs, signal), { speech } = await AN.fillerRuns(abs, signal);
  return { p, tl, abs, said, speech };
}

/** One asset's speech as numbered passages (passages.ts), from what index_moments saved; op add_passages places picks of them. Changes nothing. */
export const speech = (project: string | undefined, o: ReadOpts = {}) => readSpeech(openProject(project), o);

/** The moment catalog (moments.ts): index measures the project's media once per file version (a background job: one file at a time, low priority); find searches it. */
export const moments = {
  index: (project: string | undefined, o: { assets?: string[]; words?: boolean; subjects?: boolean; signal?: AbortSignal; progress?: (done: number, total: number) => void } = {}) => MOM.indexMoments(openProject(project), o),
  find: (project: string | undefined, o: MOM.FindOpts = {}) => MOM.findMoments(openProject(project), o),
};

/** Shorts from a long video (shorts.ts): suggest ranks candidate stretches of one source asset from what index_moments saved; it changes nothing. */
export const shorts = {
  suggest: (project: string | undefined, o: SHORTS.SuggestOpts = {}) => SHORTS.suggestShorts(openProject(project), o),
  make: async (project: string | undefined, o: SHORTS.MakeOpts) => {
    const p = openProject(project);
    await loadCanvas(); // captions are measured with the fonts
    return { ok: true, project: p.root, ...(await SHORTS.makeShorts(p, { ...o, out: o.out && given(o.out) })) };
  },
};

export const cache = {
  info: async (project?: string, signal?: AbortSignal) => { const p = openProject(project); return withHashes(() => CACHE.cacheInfo(p, () => PREP.referencedFiles(p)), signal); },
  /** dryRun: what would be removed, nothing is (not even a gone process's scratch). area: cache, previews (both by default), or what every project
   *  shares in the user cache: proxies, or shared (the HDR LUTs and the analyses made with no project open: it touches nothing else, so no scratch is swept either). */
  prune: async (project?: string, o: { maxMb?: number; olderThan?: string | number; area?: string; dryRun?: boolean; signal?: AbortSignal } = {}) => {
    const p = openProject(project), area = o.area as (typeof CACHE.PRUNE_AREAS)[number] | undefined;
    const referenced = () => PREP.referencedFiles(p);
    if (o.dryRun || area === "shared") return CACHE.prune(p, referenced, { maxMb: o.maxMb, olderThan: o.olderThan, area, dryRun: o.dryRun, signal: o.signal });
    const swept = CACHE.sweepStale(p); // what a process that is gone left in .agentcut/tmp and the cache dir
    return { ...(await CACHE.prune(p, referenced, { maxMb: o.maxMb, olderThan: o.olderThan, area, signal: o.signal })), swept };
  },
};
