import type { TranscriptWord } from "./transcript.ts";

export const DEFAULT_FILLERS = ["um", "uh", "erm", "hmm", "ờ", "à", "ừm", "ơ", "kiểu", "thì là"];
const terms = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
export const endsSentence = (s: string) => /[.!?。！？…][\p{Pe}\p{Pf}"']*$/u.test(s.trimEnd());

export type Cut = { kind: "filler" | "silence" | "retake" | "stutter"; label: string; start: number; end: number; from?: number; to?: number };
export type RoughOptions = { fillers: string[]; retakes: boolean; max_silence: number; keep_silence: number; breath: number };

export function detectCuts(words: TranscriptWord[], first: number, last: number, silences: number[][], o: RoughOptions): Cut[] {
  const retakes: Cut[] = [], fillers: Cut[] = [], tokens = words.slice(first, last + 1).map((w) => terms(w.text));
  const cutsByWords = (out: Cut[], kind: Cut["kind"], i: number, j: number) => {
    const from = i + first, to = j + first;
    out.push({ kind, from, to, start: words[from].start, end: words[to].end, label: words.slice(from, to + 1).map((w) => w.text).join(" ") });
  };
  const boundary = (i: number) => !i || endsSentence(words[first + i - 1].text) || words[first + i].start - words[first + i - 1].end >= 0.45;
  if (o.retakes) {
    let prior = -1;
    for (let i = 0; i < tokens.length; i++) {
      if (!boundary(i)) continue;
      if (prior >= 0 && i - prior >= 3 && i - prior <= 32 && words[first + i].start - words[first + prior].start <= 12) {
        let n = 0;
        while (n < i - prior && i + n < tokens.length && tokens[prior + n] && tokens[prior + n] === tokens[i + n]) n++;
        if (n >= 3 && (n === i - prior || !endsSentence(words[first + i - 1].text))) cutsByWords(retakes, "retake", prior, i - 1);
      }
      prior = i;
    }
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (!tokens[i]) continue;
      for (let n = Math.min(8, Math.floor((tokens.length - i) / 2)); n >= 1; n--) {
        if (!(boundary(i) || boundary(i + n) || n === 1) || tokens[i] !== tokens[i + n]) continue;
        const gap = words[first + i + n].start - words[first + i + n - 1].end;
        if (gap > (n === 1 ? 0.25 : 0.7) || (n === 1 && boundary(i + 1))) continue;
        let k = 1;
        while (k < n && tokens[i + k] === tokens[i + n + k]) k++;
        if (k !== n) continue;
        cutsByWords(retakes, n === 1 ? "stutter" : "retake", i, i + n - 1);
        i += n - 1;
        break;
      }
    }
  }
  const phrases = [...new Set(o.fillers.map(terms))].filter(Boolean).sort((a, b) => b.length - a.length);
  const byFirst = new Map<string, string[]>();
  for (const phrase of phrases) {
    const key = phrase.split(" ", 1)[0], list = byFirst.get(key);
    if (list) list.push(phrase); else byFirst.set(key, [phrase]);
  }
  for (let i = 0; i < tokens.length; i++) {
    for (const phrase of byFirst.get(tokens[i].split(" ", 1)[0]) ?? []) {
      let text = tokens[i], j = i;
      while (text.length < phrase.length && phrase.startsWith(text + " ") && j + 1 < tokens.length
        && words[first + j + 1].start - words[first + j].end <= 0.3 && !endsSentence(words[first + j].text)) text += " " + tokens[++j];
      if (text !== phrase) continue;
      cutsByWords(fillers, "filler", i, j); i = j; break;
    }
  }
  const pauses = silences.flatMap(([start, end]): Cut[] => {
    const pad = Math.max(o.keep_silence / 2, o.breath);
    return end - start > o.max_silence && end - start > 2 * pad ? [{ kind: "silence", label: "long silence", start: start + pad, end: end - pad }] : [];
  });
  return [...retakes, ...fillers, ...pauses];
}
