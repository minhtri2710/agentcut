// Cutting words by their place in the saved transcript: what `words` lists and `cut_words` cuts, with no timeline seconds to work out. The words belong to one
// version of the source file, so a cut names the transcript it read (transcriptToken) and one made of other words is refused.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import * as AN from "./analyze.ts";
import { transcriptFile } from "./catalog.ts";
import { type Clip, clipDur, clipStart, EditError, findClip, parseTime, resolve, round6, type Timeline, type Track } from "./model.ts";
import type { OpHelpers } from "./ops.ts";
import { playsForward } from "./playback.ts";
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

export function registerWordOps(h: OpHelpers) {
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
        return { first, last, piece, ...cutOf(first, last) };
      });
      const edits = pieces.filter((x) => picked.some((r) => r.piece === x)).map((piece) => {
        const speed = Number(piece.speed ?? 1) || 1, cin = parseTime(piece.in ?? 0), cout = cin + clipDur(piece) * speed;
        const keep: number[][] = [], gone: number[][] = [];
        const holdsSound = (x: number, y: number) => speech.some(([s, e]) => Math.min(e, y) - Math.max(s, x) > 0.02) || said.some((w) => (w.start + w.end) / 2 > x && (w.start + w.end) / 2 < y);
        let at = cin;
        const piecewise = picked.filter((r) => r.piece === piece).sort((x, y) => x.from - y.from);
        for (const r of [...piecewise, { from: cout, to: cout }]) {
          const end = Math.min(cout, r.from);
          if (end - at > STUB + 1e-6 || (end - at > 0.02 && holdsSound(at, end))) keep.push([at, end]);
          at = Math.max(at, Math.min(cout, r.to));
        }
        if (!keep.length) throw new EditError(`that cuts all of '${piece.id}'`, "bad_value", `remove_clip id=${piece.id}, or leave a word in`);
        let was = cin;
        for (const [x, y] of [...keep, [cout, cout]]) { if (x - was > 1e-3) gone.push([was, x]); was = y; }
        return { piece, keep, gone, speed };
      });
      const report = picked.map((r) => {
        const speed = Number(r.piece.speed ?? 1) || 1, cin = parseTime(r.piece.in ?? 0), at = (t: number) => round6(clipStart(r.piece) + Math.min(clipDur(r.piece), Math.max(0, (t - cin) / speed)));
        return { words: [r.first, r.last], text: text(words, r.first, r.last), start: at(r.from), end: at(r.to), ...(!r.clean && { approximate: true }) };
      });
      const segments: string[] = [], restore: Record<string, unknown>[] = [];
      let removed = 0;
      // the later pieces first: each cut moves only what comes after it
      for (const e of edits.reverse()) {
        const la = h.cuttable(tl, e.piece, "cut_words");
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
      return { id: c.id, segments, cut: report, removed_seconds: round6(removed), restore };
    });
}
