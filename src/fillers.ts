// Which words of a transcript are fillers and what cutting them out keeps: remove_fillers and the page share it, so it imports nothing.

/** Sounds that carry no meaning. A word that also means something (Vietnamese "à", "ừ", "thì", "là"; English "like", "er") is not one: a caller names it. */
export const DEFAULT_FILLERS: readonly string[] = ["um", "umm", "ummm", "uh", "uhh", "uhm", "uhmm", "erm", "ermm", "hm", "hmm", "hmmm", "ờ", "ờờ", "ờm", "ừm", "ừmm"];

/** The form words are compared in: composed (NFC), lower case, without the punctuation around it. "" for a text with no letter or digit. */
export const fillerKey = (text: string) => text.normalize("NFC").toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");

type Span = [number, number];
type Word = { text: string; start: number; end: number };

/** Seconds. A run shorter than MIN_SOUND is a piece of a word rather than a filler; one longer than MAX_SOUND per filler in it holds something else. SLACK is how far
 *  a run may reach past its words' times (engines misplace them), CLAIM what of a run a word's time must hold, short of half of it, for the run to count as that word's sound.
 *  A silent piece up to STUB between two cuts is not worth a clip, and a cut under MIN_CUT is not worth making. */
const MIN_SOUND = 0.1, MAX_SOUND = 1.2, SLACK = 0.15, CLAIM = 0.1, STUB = 0.2, MIN_CUT = 0.02;

const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));

/** Cutting the fillers of `words` out of the media stretch [from, to], given the file's speech runs `speech` (the sound between its pauses, in order).
 *  A filler is cut only where the sound shows where it begins and ends: the cut is its run, never the word's times, and only a run that is that filler's
 *  (or those fillers') alone. `removed` is the fillers cut, each with the media seconds it loses; `left` the fillers heard in the stretch whose sound no pause
 *  separates, with the word's times (`index` is the place in `words`); `keep` the pieces that stay, in order: [from, to] with nothing to cut, empty with nothing left. */
export function planFillerCuts(words: readonly Word[], speech: readonly (readonly number[])[], from: number, to: number, list: readonly string[] = DEFAULT_FILLERS) {
  const fillers = new Set(list.map(fillerKey)), heard: (Word & { index: number })[] = [], others: Word[] = [];
  words.forEach((w, index) => { const key = fillerKey(w.text); if (fillers.has(key)) heard.push({ index, text: w.text, start: w.start, end: w.end }); else if (key) others.push(w); });
  const sounds = heard.map((w) => speech.flatMap(([a, b], i) => { const n = overlap(a, b, w.start, w.end); return n > CLAIM || (n > 0 && n >= (b - a) / 2) ? [i] : []; }));
  const separable = (i: number) => {
    const [a, b] = speech[i], mine = heard.filter((_, k) => sounds[k].includes(i));
    let held = 0, at = a;
    for (const w of [...mine].sort((x, y) => x.start - y.start)) { held += overlap(at, b, w.start, w.end); at = Math.max(at, w.end); }
    return b - a >= MIN_SOUND && b - a <= MAX_SOUND * mine.length && held >= (b - a) / 2
      && a >= Math.min(...mine.map((w) => w.start)) - SLACK && b <= Math.max(...mine.map((w) => w.end)) + SLACK
      && !others.some((w) => (w.start + w.end) / 2 >= a && (w.start + w.end) / 2 <= b);
  };
  const removed: (Word & { index: number })[] = [], left: (Word & { index: number })[] = [], cuts = new Set<number>();
  heard.forEach((w, k) => {
    const [i, more] = sounds[k], run = i !== undefined && more === undefined && separable(i) ? speech[i] : null;
    const [a, b] = run ?? [w.start, w.end], start = Math.max(from, a), end = Math.min(to, b);
    if (end - start <= MIN_CUT) return; // outside the stretch
    (run ? removed : left).push({ ...w, start, end });
    if (run) cuts.add(i!);
  });
  if (!cuts.size) return { keep: [[from, to]] as Span[], removed, left };
  const keep: Span[] = [];
  let at = from;
  const piece = (end: number) => {
    if (end - at > STUB + 1e-6 || (end - at > MIN_CUT && (speech.some(([a, b]) => overlap(a, b, at, end) > MIN_CUT) || others.some((w) => (w.start + w.end) / 2 > at && (w.start + w.end) / 2 < end)))) keep.push([at, end]);
  };
  for (const i of [...cuts].sort((x, y) => x - y)) { const [a, b] = speech[i]; piece(Math.max(from, a)); at = Math.max(at, Math.min(to, b)); }
  piece(to);
  return { keep, removed, left };
}
