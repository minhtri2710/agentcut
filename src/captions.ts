// Caption sources: word timings, SRT/VTT parsing, paging. Pure (no Skia).
import { readFileSync } from "node:fs";
import { type Dict, EditError, parseTime } from "./model.ts";

// ------------------------------------------------------------------ captions
export interface CWord { text: string; start: number; end: number }
export const WORD_POP = 0.12, PAGE_POP = 0.1;

const VTT_ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", lrm: "\u200e", rlm: "\u200f" };

export function parseSrt(path: string): CWord[] {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e: any) { throw new EditError(`cannot read subtitle file ${path}: ${e.code === "ENOENT" ? "not found" : e.code ?? e.message}`, e.code === "ENOENT" ? "not_found" : "bad_media", `check the srt path: ${path}`); }
  const raw = text.replace(/^﻿/, "").replace(/\r/g, "");
  // the WEBVTT header (not the extension) marks WebVTT: its cue text is markup with character references, SubRip has none
  const vtt = /^WEBVTT(?![^ \t\n])/.test(raw);
  const ts = /(\d+:)?(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+:)?(\d+):(\d+)[,.](\d+)/;
  const sec = (h: string | undefined, m: string, s: string, ms: string) => (h ? parseInt(h) : 0) * 3600 + +m * 60 + +s + +ms / 10 ** ms.length;
  const out: CWord[] = [];
  for (const b of raw.split(/\n\s*\n/)) {
    const lines = b.trim().split("\n").filter((l) => l.trim());
    if (vtt && /^(NOTE|STYLE|REGION)(?![^ \t])/.test(lines[0] ?? "")) continue; // comment, style and region blocks hold no cue
    const i = lines.findIndex((l) => ts.test(l));
    if (i < 0) continue;
    const g = ts.exec(lines[i])!;
    let text = lines.slice(i + 1).join(" ").replace(/<[^>]+>/g, "").replace(/--\u2060>/g, "-->"); // formatCues writes the cue arrow as --U+2060>
    if (vtt) text = text.replace(/&(?:(amp|lt|gt|nbsp|lrm|rlm)|#(\d+)|#[xX]([\da-fA-F]+));/g, (m, name, dec, hex) => { // names are case-sensitive, as in HTML
      if (name) return VTT_ENTITY[name];
      const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    });
    text = text.trim();
    if (text) out.push({ text, start: sec(g[1], g[2], g[3], g[4]), end: sec(g[5], g[6], g[7], g[8]) });
  }
  return out;
}

/** The one word rule for caption and text content: ASCII whitespace (space, tab, LF, CR, FF, VT) separates words. Every other space,
 * the no-break spaces and the Unicode spaces (U+00A0, U+2000-U+200A, U+202F, U+3000 ...), stays inside a word and keeps its own width. */
const WORD_SPACE = String.raw`[ \t\n\r\f\v]+`;
const WORD_SPLIT = new RegExp(WORD_SPACE);
export const splitWords = (text: string): string[] => text.split(WORD_SPLIT).filter(Boolean);

export function phrasesToWords(phrases: CWord[]): CWord[] {
  const words: CWord[] = [];
  for (const ph of phrases) {
    const toks = splitWords(ph.text);
    const total = toks.reduce((a, t) => a + t.length + 1, 0);
    let t = ph.start;
    for (const tok of toks) {
      const d = ((ph.end - ph.start) * (tok.length + 1)) / total;
      words.push({ text: tok, start: +t.toFixed(3), end: +(t + d).toFixed(3) });
      t += d;
    }
  }
  return words;
}

const SENTENCE_BREAK = new RegExp(`(?<=[.!?…])${WORD_SPACE}`);
const CLAUSE_BREAK = new RegExp(`(?<=[.!?…,;:])${WORD_SPACE}`);
/** The sentences of a script (the unit a voiceover is synthesized in); a script with no sentence break is one part. */
export function splitSentences(text: string): string[] {
  const parts = text.trim().split(SENTENCE_BREAK).filter(Boolean);
  return parts.length ? parts : [text];
}

/** Word timings for one sentence read aloud: its clauses map 1:1 onto detected speech segments when the counts agree,
 * so captions pause with the voice; otherwise the words spread over first..last speech. */
export function scriptToWords(text: string, speech: number[][]): CWord[] {
  const parts = text.trim().split(CLAUSE_BREAK).filter(Boolean);
  if (parts.length > 1 && parts.length === speech.length) return phrasesToWords(parts.map((p, i) => ({ text: p, start: speech[i][0], end: speech[i][1] })));
  return phrasesToWords([{ text, start: speech[0][0], end: speech[speech.length - 1][1] }]);
}

/** A caption word's times in seconds: start/end, or their short forms s/e (both are read where a words list is given). */
export const wordTimes = (w: Dict) => ({ start: parseTime(w.start ?? w.s ?? 0, "caption word start"), end: parseTime(w.end ?? w.e ?? 0, "caption word end") });

export function captionWords(c: Dict): CWord[] {
  if (c.words?.length)
    return c.words.flatMap((w: any) => {
      const { start, end } = wordTimes(w);
      const toks = splitWords(String(w.text ?? w.word ?? w.w ?? "").trim());
      if (toks.length <= 1) return toks.map((text) => ({ text, start, end })); // an entry with several words is shared out below: layout would split it anyway
      const total = toks.reduce((a, t) => a + t.length, 0);
      let at = 0;
      return toks.map((text, i) => { const from = start + ((end - start) * at) / total; at += text.length; return { text, start: from, end: i === toks.length - 1 ? end : start + ((end - start) * at) / total }; });
    });
  if (c.srt) return phrasesToWords(parseSrt(c.srt));
  return [];
}

const CLAUSE_END = /[.!?,;:]$/;
/** Pages of at most maxWords words; a page also ends at clause punctuation and at a pause over maxGap. With maxWords >= 3 a page closes one word early
 * when the word after this one ends the clause with no pause (<= maxGap/2), so that word does not stand alone. */
export function captionPages(words: CWord[], maxWords: number | undefined, maxGap = 0.6): number[][] {
  maxWords ??= 3; // a captions clip's max_words default (schema.ts CAPTION_FIELDS documents it)
  const pages: number[][] = [];
  let cur: number[] = [];
  words.forEach((w, i) => {
    const last = cur.length ? words[cur[cur.length - 1]] : null, next = words[i + 1];
    const orphan = maxWords >= 3 && cur.length === maxWords - 1 && !CLAUSE_END.test(w.text) && !!next && CLAUSE_END.test(next.text) && next.start - w.end <= maxGap / 2;
    if (last && (cur.length >= maxWords || w.start - last.end > maxGap || CLAUSE_END.test(last.text) || orphan)) { pages.push(cur); cur = []; }
    cur.push(i);
  });
  if (cur.length) pages.push(cur);
  return pages;
}


/** [start, end] (clip-local seconds) each page is on screen: until the next page starts, at most 0.6 s past its last word (0.3 s for the last page). */
export function pageSpans(words: CWord[], pages: number[][]): [number, number][] {
  return pages.map((pg, pi) => {
    const s = words[pg[0]].start, e = words[pg[pg.length - 1]].end;
    const nxt = pi + 1 < pages.length ? words[pages[pi + 1][0]].start : null;
    return [s, Math.max(e, nxt !== null ? Math.min(nxt, e + 0.6) : e + 0.3)];
  });
}
