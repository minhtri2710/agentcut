// Cutting words by their place in the saved transcript: what `words` lists and `cut_words` cuts, with no timeline seconds to work out. The words belong to one
// version of the source file, so a cut names the transcript it read (transcriptToken) and one made of other words is refused.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import * as AN from "./analyze.ts";
import { transcriptFile } from "./catalog.ts";
import { fillerKey } from "./fillers.ts";
import { allClips, type Clip, clipDur, clipStart, EditError, findClip, parseTime, resolve, round6, type Timeline, type Track } from "./model.ts";
import type { OpHelpers } from "./ops.ts";
import { playsForward } from "./playback.ts";
import { type Cut, KEEP_SILENCE, LEAST_KEEP, MIN_SILENCE, planRoughCut, type RoughOptions, stretches } from "./rough-cut.ts";
import { readClip, type Word } from "./takes.ts";

/** Media seconds: a silent stretch no longer than this between two cuts is not worth a clip. */
const STUB = 0.2;

/** the name of one transcript of one version of a file: a cut made with another is refused */
export const transcriptToken = (root: string, abs: string, words: readonly Word[]) =>
  createHash("sha256").update(JSON.stringify([basename(transcriptFile(root, abs)), words.map((w) => [w.text, w.start, w.end])])).digest("hex").slice(0, 16);

/** The clip the words are read through, or why it has none to read. */
export function wordClip(tl: Timeline, id: unknown, what: string): { tr: Track; c: Clip } {
  const [tr, , c] = findClip(tl, id as string);
  if (c.type !== "video" && c.type !== "audio") throw new EditError(`${what} needs a video or audio clip`, "bad_type", "pass the id of a clip that has spoken sound");
  if (!playsForward(c)) throw new EditError(`${what} cannot read '${c.id}' word by word: it plays ${c.reverse ? "reversed" : c.freeze ? "a frozen frame" : c.loop ? "looped" : "with a speed ramp"}`, "unsupported",
    `update_clip id=${c.id} to remove ${c.reverse ? "reverse" : c.freeze ? "freeze" : c.loop ? "loop" : "keyframes.speed"} first`);
  return { tr, c };
}

const text = (words: readonly Word[], first: number, last: number) => words.slice(first, last + 1).map((w) => w.text).join(" ");

/** What the `words` read says of clip `id`: every word of its file with its place in the transcript and on the timeline, and the takes it still plays. */
export function listWords(tl: Timeline, id: unknown, words: readonly Word[], speech: number[][], language: string | null) {
  const { tr, c } = wordClip(tl, id, "words");
  const { by, at, groups, cutOf } = readClip(tr.clips, c, words, speech, language);
  const takes = groups.map((g) => ({
    takes: g.map(({ first, last, take }, k) => ({ words: [first, last], text: text(words, first, last), start: round6(at[first].t0), end: round6(at[last].t1),
      ...(k < g.length - 1 && take && { reason: take.reason, confidence: take.confidence }), ...(!cutOf(first, last).clean && { approximate: true }) })),
    stays: g.length - 1,
    cut: g.slice(0, -1).map((a) => [a.first, a.last]),
  }));
  return { id: c.id, words: words.map((w, i) => ({ i, text: w.text, start: round6(at[i].t0), end: round6(at[i].t1), played: !!by[i], ...(by[i] && by[i] !== c && { clip: by[i]!.id }) })), takes };
}

/** The one way words are cut (cut_words, rough_cut): media stretches taken out of pieces of one clip. A kept run beside them of up to `stub` media seconds that
 *  holds no sound and no word goes too; restore lists the ops that put each stretch back. */
function cutStretches(h: OpHelpers, tl: Timeline, tr: Track, pieces: Clip[], picked: { piece: string; from: number; to: number }[], said: readonly Word[], speech: number[][], opName: string, stub = STUB) {
  const edits = pieces.filter((x) => picked.some((r) => r.piece === x.id)).map((piece) => {
    const speed = Number(piece.speed ?? 1) || 1, cin = parseTime(piece.in ?? 0), cout = cin + clipDur(piece) * speed;
    const keep: number[][] = [], gone: number[][] = [];
    const holdsSound = (x: number, y: number) => speech.some(([s, e]) => Math.min(e, y) - Math.max(s, x) > 0.02) || said.some((w) => (w.start + w.end) / 2 > x && (w.start + w.end) / 2 < y);
    let at = cin;
    const piecewise = picked.filter((r) => r.piece === piece.id).sort((x, y) => x.from - y.from);
    for (const r of [...piecewise, { from: cout, to: cout }]) {
      const end = Math.min(cout, r.from);
      if (end - at > stub + 1e-6 || (end - at > 0.02 && holdsSound(at, end))) keep.push([at, end]);
      at = Math.max(at, Math.min(cout, r.to));
    }
    if (!keep.length) throw new EditError(`that cuts all of '${piece.id}'`, "bad_value", `remove_clip id=${piece.id}, or leave a word in`);
    let was = cin;
    for (const [x, y] of [...keep, [cout, cout]]) { if (x - was > 1e-3) gone.push([was, x]); was = y; }
    return { piece, keep, gone, speed };
  });
  const segments: string[] = [], restore: Record<string, unknown>[] = [];
  let removed = 0;
  // the later pieces first: each cut moves only what comes after it
  for (const e of edits.reverse()) {
    const la = h.cuttable(tl, e.piece, opName);
    const ids = h.keepSegments(tl, tr, tr.clips.indexOf(e.piece), e.piece, la, e.keep);
    resolve(tl);
    segments.unshift(...ids);
    removed += e.gone.reduce((n, [x, y]) => n + (y - x) / e.speed, 0);
    for (const [x, y] of [...e.gone].reverse()) {
      const k = e.keep.findIndex(([s]) => s >= y - 1e-6); // the kept run after the stretch
      if (k < 0) restore.push({ op: "restore_range", id: ids[ids.length - 1], to: round6(y) });
      else if (k > 0) restore.push({ op: "restore_range", id: ids[k - 1] });
      // at the head of the piece: its own head grows back, whatever an earlier cut left before it (`to` above: its own tail)
      else restore.push({ op: "restore_range", id: ids[0], from: round6(x) });
    }
  }
  return { segments, removed, restore };
}

/** The words a cut's list is told to treat as fillers instead of the default list (remove_fillers, rough_cut, suggest_cuts). */
export function fillerList(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!(Array.isArray(v) && v.length && v.every((w) => typeof w === "string" && fillerKey(w) && !/\s/.test(w.trim()))))
    throw new EditError(`${field} must be a list of single words`, "bad_value", `e.g. ${field}=["um","like"]; leave it out for the default list`);
  return v as string[];
}

/** The arguments of suggest_cuts and rough_cut, one check for both and for CLI and MCP. */
export function roughOptions(a: { min_silence?: unknown; keep_silence?: unknown; fillers?: unknown }): Required<Pick<RoughOptions, "minSilence" | "keepSilence">> & RoughOptions {
  const seconds = (v: unknown, name: string, d: number) => {
    if (v === undefined || v === null) return d;
    if (typeof v !== "number" || !Number.isFinite(v) || v < LEAST_KEEP || v > 60) throw new EditError(`${name} must be seconds from ${LEAST_KEEP} to 60, got ${JSON.stringify(v) ?? v}`, "bad_value", `e.g. ${name}=${d}`);
    return v;
  };
  const minSilence = seconds(a.min_silence, "min_silence", MIN_SILENCE), keepSilence = seconds(a.keep_silence, "keep_silence", Math.min(KEEP_SILENCE, minSilence));
  if (keepSilence > minSilence) throw new EditError(`keep_silence (${keepSilence}) is longer than min_silence (${minSilence}), so no pause could be shortened to it`, "bad_value", "keep_silence at most min_silence");
  const fillers = fillerList(a.fillers, "fillers");
  return { minSilence, keepSilence, ...(fillers && { fillers }) };
}

/** The list of clip `c` and the name a cut must give to be taken from it: of the words, the file's measured sound, the clip with its pieces and detached sound,
 *  and the cuts themselves (so other arguments, or a changed clip, make another name). */
function roughList(tl: Timeline, tr: Track, c: Clip, token: string, words: readonly Word[], speech: number[][], language: string | null, o: RoughOptions) {
  const plan = planRoughCut(tr.clips, c, words, speech, language, o);
  const placed = (x: Clip) => [x.id, x.in ?? 0, x.duration, x.speed ?? 1, x.start ?? 0];
  const ids = new Set(plan.pieces.map((p) => p.id));
  const sound = [...allClips(tl.tracks)].filter((x) => x.type === "audio" && ids.has(x.attach_to as string)).map((x) => [...placed(x), x.offset ?? 0]);
  const list = createHash("sha256").update(JSON.stringify([token, speech, plan.pieces.map(placed), sound, plan.cuts.map((x) => [x.kind, x.parts])])).digest("hex").slice(0, 16);
  return { ...plan, list };
}

const why = (c: Cut) => c.kind === "filler" ? "a filler word between pauses" : c.kind === "silence" ? `a pause of ${c.pause!.toFixed(1)} s, shortened`
  : `said again right after (${c.reason}); the later attempt stays${c.approximate ? "; no pause separates it, so listen there" : ""}`;
/** a cut as the read and the result show it */
const shown = (c: Cut, words: readonly Word[]) => ({ cut: c.cut, kind: c.kind, start: round6(c.start), end: round6(c.end), ...(c.words.length && { text: c.words.map((i) => words[i].text).join(" ") }) });

/** What suggest_cuts says of clip `id`: every cut proposed, in time order, and what was found but is not proposed. */
export function listCuts(tl: Timeline, id: unknown, token: string, words: readonly Word[], speech: number[][], language: string | null, o: RoughOptions) {
  const { tr, c } = wordClip(tl, id, "suggest_cuts");
  const { list, cuts, not } = roughList(tl, tr, c, token, words, speech, language, o);
  const speed = Number(c.speed ?? 1) || 1;
  const all = stretches(cuts, new Set(cuts.map((x) => x.cut))).reduce((n, x) => n + (x.to - x.from) / speed, 0);
  return {
    id: c.id, list,
    cuts: cuts.map((x) => ({ ...shown(x, words), why: why(x), ...(x.reason && { reason: x.reason }), ...(x.pause !== undefined && { pause_seconds: round6(x.pause) }), confidence: x.confidence, ...(x.approximate && { approximate: true }), ...(x.within && { within: x.within }), saves_seconds: round6(x.saves) })),
    not_proposed: not.map((x) => ({ kind: x.kind, start: round6(x.start), end: round6(x.end), ...(x.words.length && { text: x.words.map((i) => words[i].text).join(" ") }), code: x.code, why: x.why })),
    saves_seconds: round6(all),
  };
}

export function registerWordOps(h: OpHelpers) {
  h.op("rough_cut", "Cut filler words, long silences and takes said again out of a video/audio clip in one undo step, from the list you read and picked from (CLI agentcut suggest-cuts ID, MCP suggest_cuts; nothing is cut before that). cuts names the ones to make by number; order does not matter, and a cut not named is left as it is. A cut with 'within' is already made by the take it names. A video's detached audio is cut the same way, on a free track the later pieces close up, and the result's restore lists the ops that put each stretch back. Pass the same min_silence, keep_silence and fillers as the read. Refused: stale_list (the words, the file, the clip or those arguments changed).",
    { id: "clip id", list: "the 'list' of the cuts read", cuts: "[1,3,...] numbers of the cuts to make", min_silence: `s (${MIN_SILENCE}), as read`, keep_silence: `s (${KEEP_SILENCE}), as read`, fillers: "as read (the default filler words)" }, (p, tl, a) => {
      const picked = a.cuts;
      if (!Array.isArray(picked) || !picked.length || !picked.every((n) => Number.isInteger(n) && n >= 1))
        throw new EditError("cuts must be a list of numbers of cuts", "bad_value", "e.g. cuts=[1,3]: the 'cut' of each one to make, as suggest_cuts lists them");
      const o = roughOptions(a);
      resolve(tl);
      const { tr, c } = wordClip(tl, a.id, "rough_cut");
      const path = p.abs(tl.assets[c.asset].path), saved = AN.currentWords(p.root, path);
      const stale = () => new EditError(`this is not the list the cuts of '${c.id}' were picked from: its words, its file, the clip or the arguments changed`, "stale_list", `read the list again (agentcut suggest-cuts ${c.id} / suggest_cuts) and pick again`);
      if (!saved) throw stale();
      const { speech } = AN.analysis(p, { kind: "filler_runs", path });
      const plan = roughList(tl, tr, c, transcriptToken(p.root, path, saved.words), saved.words, speech, saved.language ?? null, o);
      if (a.list !== plan.list) throw stale();
      const unknown = picked.find((n) => n > plan.cuts.length);
      if (unknown !== undefined) throw new EditError(`there is no cut ${unknown}: the list has ${plan.cuts.length}`, "bad_value", `cuts run from 1 to ${plan.cuts.length}`);
      const want = new Set<number>(picked), report = plan.cuts.filter((x) => want.has(x.cut)).map((x) => shown(x, saved.words));
      // half a kept pause left between a shortened silence and the cut beside it would be a clip of nothing
      const residue = Math.max(STUB, (o.keepSilence / 2) * (Number(c.speed ?? 1) || 1) + 0.02);
      const { segments, removed, restore } = cutStretches(h, tl, tr, plan.pieces, stretches(plan.cuts, want), plan.said, speech, "rough_cut", residue);
      return { id: c.id, segments, cut: report, removed_seconds: round6(removed), restore };
    });
  h.op("cut_words", "Cut words out of a video/audio clip by their place in its transcript, with no timeline seconds to work out: read them first (CLI agentcut words ID, MCP clip_words), which also lists takes said again (a restart, a repeat, a correction, a stutter) and which would stay. Each range [first, last] is cut in the pauses around it from the piece of the clip that plays it (approximate: true where no pause separates it, so listen there); one call is one undo step, and the result's restore lists the ops that put each stretch back. A video's detached audio is cut the same way, and on a free track the later pieces close up. Refused: stale_transcript (the file or its words changed), not_played (words this clip no longer plays, or a range over two pieces).",
    { id: "clip id", transcript: "the 'transcript' of the words read", ranges: "[[first, last], ...] places of words in that transcript, both cut" }, (p, tl, a) => {
      const ranges = a.ranges;
      if (!Array.isArray(ranges) || !ranges.length || !ranges.every((r) => Array.isArray(r) && r.length === 2 && r.every((n) => Number.isInteger(n) && n >= 0) && r[0] <= r[1]))
        throw new EditError("ranges must be a list of [first, last] places of words", "bad_value", "e.g. ranges=[[4,7]] cuts words 4, 5, 6 and 7");
      resolve(tl);
      const { tr, c } = wordClip(tl, a.id, "cut_words");
      const path = p.abs(tl.assets[c.asset].path), saved = AN.currentWords(p.root, path);
      const stale = () => new EditError(`the transcript of '${c.id}' is not the one these places were read from: its file or its words changed`, "stale_transcript", `read the words again (agentcut words ${c.id} / clip_words) and pick again`);
      if (!saved || a.transcript !== transcriptToken(p.root, path, saved.words)) throw stale();
      const words = saved.words;
      const past = ranges.find(([, last]) => last >= words.length);
      if (past) throw new EditError(`there is no word ${past[1]}: the transcript has ${words.length}`, "bad_value", `places run from 0 to ${words.length - 1}`);
      const { speech } = AN.analysis(p, { kind: "filler_runs", path });
      const { pieces, said, holder, cutOf } = readClip(tr.clips, c, words, speech, null);
      const picked = ranges.map(([first, last]) => {
        const piece = holder(first, last);
        if (!piece) throw new EditError(`'${c.id}' and its pieces do not play words ${first} to ${last} in one piece`, "not_played", "read the words again: pick words marked played, and one range per piece (its 'clip')");
        return { first, last, clip: piece, piece: piece.id as string, ...cutOf(first, last) };
      });
      const report = picked.map((r) => {
        const speed = Number(r.clip.speed ?? 1) || 1, cin = parseTime(r.clip.in ?? 0), at = (t: number) => round6(clipStart(r.clip) + Math.min(clipDur(r.clip), Math.max(0, (t - cin) / speed)));
        return { words: [r.first, r.last], text: text(words, r.first, r.last), start: at(r.from), end: at(r.to), ...(!r.clean && { approximate: true }) };
      });
      const { segments, removed, restore } = cutStretches(h, tl, tr, pieces, picked, said, speech, "cut_words");
      return { id: c.id, segments, cut: report, removed_seconds: round6(removed), restore };
    });
}
