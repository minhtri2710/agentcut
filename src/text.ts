// Text layout + rendering on Skia. Word-level layout so captions can highlight / reveal words.
import * as Skia from "@napi-rs/canvas";
import { type Canvas, createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { setCanvas } from "./canvas.ts";
import { splitWords } from "./captions.ts";
import { cssFont, type FontSpec, resolveFont } from "./fonts.ts";
import { css, type Dict, parseColor, parseLen } from "./model.ts";
import { bgPad, textBox, textMargin } from "./safe-area.ts";

setCanvas(Skia);

export class TextStyle {
  font: FontSpec; size: number; fill: string; gradient?: Dict; strokeW: number; strokeC?: string;
  bg?: Dict; shadow?: { color: string; x: number; y: number; blur: number }; glow?: { color: string; blur: number };
  align: "left" | "center" | "right"; lineHeight: number; letterSpacing: number; uppercase: boolean; k: number;
  constructor(c: Dict, k: number, baseMin: number) {
    const b = textBox(c, k, baseMin);
    this.k = k;
    this.font = resolveFont(c.font, c.weight, c.italic);
    this.size = b.size;
    this.fill = css(c.color ?? "white");
    this.gradient = c.gradient;
    this.strokeW = b.strokeW;
    this.strokeC = c.stroke ? css(c.stroke.color ?? "black") : undefined;
    this.bg = b.bg;
    if (b.shadow) this.shadow = { ...b.shadow, color: css(b.shadow.color ?? "#000000aa") };
    if (b.glow) this.glow = { ...b.glow, color: css(b.glow.color ?? "#00e5ff") };
    this.align = c.align ?? "center";
    this.lineHeight = Number(c.line_height ?? 1.15);
    this.letterSpacing = Number(c.letter_spacing ?? 0) * k;
    this.uppercase = !!c.uppercase;
  }
  get css() { return cssFont(this.font, this.size); }
}

interface Word { text: string; x: number; w: number; i: number; more?: true } // more: a piece of a broken word that continues on the next line
interface Line { words: Word[]; w: number }

let mctx: SKRSContext2D | null = null;
function measure(style: TextStyle, s: string) {
  mctx ??= createCanvas(4, 4).getContext("2d");
  mctx.font = style.css;
  return mctx.measureText(s).width + style.letterSpacing * Math.max(0, [...s].length - 1);
}
function metrics(style: TextStyle) {
  mctx ??= createCanvas(4, 4).getContext("2d");
  mctx.font = style.css;
  const m = mctx.measureText("Ágjy");
  const asc = m.fontBoundingBoxAscent || style.size * 0.9, desc = m.fontBoundingBoxDescent || style.size * 0.25;
  return { asc, desc };
}

function inkOf(style: TextStyle, line: Line, key: "actualBoundingBoxAscent" | "actualBoundingBoxDescent") {
  mctx!.font = style.css;
  return Math.max(0, ...line.words.map((w) => mctx!.measureText(w.text)[key]));
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (s: string) => [...segmenter.segment(s)].map((g) => g.segment);

// CJK text has no spaces: a line may break between two CJK characters (Han, Hiragana, Katakana, Hangul, the CJK Symbols and Punctuation
// block and the fullwidth forms). Kinsoku, minimal: no line starts with a closing mark and none ends with an opening one (the closing/opening
// brackets, commas, full stops, colons, ?!, and the middle dot of the CJK punctuation blocks), so a mark stays with the character it follows/precedes.
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\u3000-\u303f\uff00-\uffef]/u;
const NO_LINE_START = new Set([..."、。，．・：；？！）］｝」』】〕〉》〗〙〛"]);
// A grapheme reveal draws a word of these scripts whole and shows each grapheme as a band of it: their letters join their neighbours (Arabic, Syriac, N'Ko,
// Mandaic, Adlam, Hanifi Rohingya, Mongolian, Phags-pa) or run right to left (Hebrew, Thaana, Samaritan too), which a grapheme drawn alone does not show.
const RTL_LETTER = /^[\p{scx=Arab}\p{scx=Hebr}\p{scx=Syrc}\p{scx=Thaa}\p{scx=Nkoo}\p{scx=Samr}\p{scx=Mand}\p{scx=Adlm}\p{scx=Rohg}]/u;
const SHAPED = /[\p{scx=Arab}\p{scx=Hebr}\p{scx=Syrc}\p{scx=Thaa}\p{scx=Nkoo}\p{scx=Samr}\p{scx=Mand}\p{scx=Adlm}\p{scx=Rohg}\p{scx=Mong}\p{scx=Phag}]/u;
const NO_LINE_END = new Set([..."（［｛「『【〔〈《〖〘〚"]);

/** Greedy pieces of one word that each fit maxWidth (a single glyph wider than that stands alone). The first piece may only use `room` (what is left on the
 * current line); it is empty when not even one unbreakable run fits there. A piece ends at a CJK break or, with none, at a grapheme.
 * Measures per grapheme, so only for words that do not fit. */
function breakWord(style: TextStyle, word: string, maxWidth: number, room = maxWidth): [string, number][] {
  const gs = graphemes(word), out: [string, number][] = [];
  const canBreak = (i: number) => CJK.test(gs[i - 1]) && CJK.test(gs[i]) && !NO_LINE_START.has(gs[i]) && !NO_LINE_END.has(gs[i - 1]);
  let start = 0, brk = -1, w = 0;
  for (let i = 0; i < gs.length; i++) {
    if (i > start && canBreak(i)) brk = i;
    w = measure(style, gs.slice(start, i + 1).join(""));
    const onFirst = !out.length && room < maxWidth;
    if (w <= (out.length ? maxWidth : room) || (i === start && !onFirst)) continue;
    let b = brk > start ? brk : onFirst ? start : i;
    if (brk <= start && !onFirst) while (b > start + 1 && (NO_LINE_START.has(gs[b]) || NO_LINE_END.has(gs[b - 1]))) b--; // forced break: still keep a mark with its neighbour
    out.push([gs.slice(start, b).join(""), b > start ? measure(style, gs.slice(start, b).join("")) : 0]);
    start = b; brk = -1; i = b - 1;
  }
  out.push([gs.slice(start).join(""), w]);
  return out;
}

export function layout(text: string, style: TextStyle, maxWidth: number) {
  const space = measure(style, " ") + style.letterSpacing;
  const lines: Line[] = [];
  let idx = 0;
  for (const para of text.split("\n")) {
    let cur: Word[] = [], curW = 0;
    for (const word of splitWords(para)) {
      const ww = measure(style, word);
      const fill = cur.length > 0 && curW + space + ww > maxWidth && CJK.test(word); // a CJK word that does not fit after earlier words starts on this line
      if (ww > maxWidth || fill) { // wider than an empty line (a long token, or CJK text with no spaces), or CJK text to fill the line: break it; every piece keeps the word's index
        if (cur.length && !fill) { lines.push({ words: cur, w: curW }); cur = []; curW = 0; }
        const pieces = breakWord(style, word, maxWidth, fill ? maxWidth - curW - space : maxWidth);
        pieces.forEach(([piece, w], k) => {
          const more = k < pieces.length - 1;
          if (piece) { const x = cur.length ? curW + space : 0; cur.push(more ? { text: piece, x, w, i: idx, more } : { text: piece, x, w, i: idx }); curW = x + w; }
          if (more && cur.length) { lines.push({ words: cur, w: curW }); cur = []; curW = 0; }
        });
        idx++;
        continue;
      }
      if (cur.length && curW + space + ww > maxWidth) { lines.push({ words: cur, w: curW }); cur = []; curW = 0; }
      const x = curW + (cur.length ? space : 0);
      cur.push({ text: word, x, w: ww, i: idx++ });
      curW = x + ww;
    }
    lines.push({ words: cur, w: curW });
  }
  const { asc: fa, desc: fd } = metrics(style);
  // a glyph can leave the font's ascent/descent (a colour emoji from a fallback font): the box takes the first line's ascent and the last line's descent; the pitch stays the font's
  const asc = Math.max(fa, inkOf(style, lines[0], "actualBoundingBoxAscent")), desc = Math.max(fd, inkOf(style, lines.at(-1)!, "actualBoundingBoxDescent"));
  const lh = (fa + fd) * style.lineHeight;
  return { lines, width: Math.max(1, ...lines.map((l) => l.w)), lh, asc, glyphH: asc + desc, count: idx };
}

/** One unit of a staggered reveal: opacity and lift in px at the drawing scale. */
export interface RevealUnit { a: number; dy: number }
/** How many units a reveal of `text` has: graphemes without the white space between words (so a letter with its marks is one unit, composed or decomposed), or words. */
export const revealCount = (text: string, unit: "grapheme" | "word", uppercase = false) => {
  const t = uppercase ? text.toUpperCase() : text;
  return unit === "word" ? splitWords(t).length : splitWords(t).reduce((n, w) => n + graphemes(w).length, 0);
};
interface TextOpts { room?: number; units?: { unit: "grapheme" | "word"; states: RevealUnit[] }; visibleChars?: number | null; visibleWords?: number | null; activeWord?: number | null; highlightColor?: string; highlightBg?: string }


/** canvas px of the widest word of `text` (as renderText cases it) that layout keeps whole: a wrap width below it breaks that word (CJK breaks anyway) */
export const widestWord = (text: string, style: TextStyle) =>
  Math.max(0, ...splitWords(style.uppercase ? text.toUpperCase() : text).filter((w) => !CJK.test(w)).map((w) => measure(style, w)));

/** Where each grapheme of a word whose left edge is at canvas x `x0` sits as the canvas draws it (a left-to-right line): [left, right] in canvas px. A simple bidi
 *  resolution: right-to-left letters are level 1; digits after one are level 2 (read left to right inside it), a separator between two digits (2.5, 10:30, ٢٫٥)
 *  and a percent or currency sign beside one with them; other letters, and digits at the start or after a left-to-right letter, are level 0; punctuation between two right-to-left sides is level 1, else 0.
 *  Each level-1+ block is laid out from its right edge. Bands meet at whole canvas pixels (no seam where two half-covered pixels meet), and the outer two reach
 *  past the word (its stroke, glow and overhang). */
function graphemeBands(style: TextStyle, gs: string[], x0: number): [number, number][] {
  const cls = gs.map((g) => (/^\p{Nd}/u.test(g) ? "D" : /^\p{L}/u.test(g) ? (RTL_LETTER.test(g) ? "R" : "L") : "N"));
  cls.forEach((c, i) => { if (c === "N" && /^[.,:\u066b\u066c]$/u.test(gs[i]) && cls[i - 1] === "D" && cls[i + 1] === "D") cls[i] = "D"; });
  const sign = (i: number) => cls[i] === "N" && /^[%\u2030\u066a\p{Sc}]$/u.test(gs[i]); // a percent or currency sign next to a number goes with it (50%, $50)
  for (let i = 0; i < gs.length; i++) if (cls[i] === "D") { for (let k = i - 1; sign(k); k--) cls[k] = "D"; for (let k = i + 1; sign(k); k++) cls[k] = "D"; }
  const lv = cls.map(() => 0);
  let strong = "L";
  cls.forEach((c, i) => { if (c === "R") { lv[i] = 1; strong = "R"; } else if (c === "L") strong = "L"; else if (c === "D") lv[i] = strong === "R" ? 2 : 0; });
  for (let i = 0; i < gs.length; i++) {
    if (cls[i] !== "N") continue;
    let j = i; while (j < gs.length && cls[j] === "N") j++;
    if (i > 0 && j < gs.length && lv[i - 1] > 0 && lv[j] > 0) for (let k = i; k < j; k++) lv[k] = 1;
    i = j - 1;
  }
  const w = (a: number, b: number) => (b > a ? measure(style, gs.slice(a, b).join("")) : 0), out: [number, number][] = [];
  for (let i = 0; i < gs.length; ) {
    let j = i; while (j < gs.length && (lv[j] > 0) === (lv[i] > 0)) j++;
    const x0 = w(0, i) + (i ? style.letterSpacing : 0);
    if (!lv[i]) for (let k = i; k < j; k++) out[k] = [x0 + w(i, k), x0 + w(i, k + 1)];
    else {
      let right = x0 + w(i, j);
      for (let s = i; s < j; ) {
        let e = s; while (e < j && lv[e] === lv[s]) e++;
        const r = right, l = right - w(s, e);
        for (let k = s; k < e; k++) out[k] = lv[s] === 2 ? [l + w(s, k), l + w(s, k + 1)] : [r - w(s, k + 1), r - w(s, k)];
        right = l; s = e;
      }
    }
    i = j;
  }
  const order = out.map((_, k) => k).sort((a, b) => out[a][0] - out[b][0]);
  order.forEach((k, n) => {
    const prev = order[n - 1], cut = prev === undefined ? -Infinity : Math.round(x0 + (out[prev][1] + out[k][0]) / 2);
    out[k][0] = cut; if (prev !== undefined) out[prev][1] = cut;
  });
  if (order.length) out[order.at(-1)!][1] = Infinity;
  return out;
}

export function renderText(text: string, style: TextStyle, maxWidth: number, o: TextOpts = {}): Canvas {
  if (style.uppercase) text = text.toUpperCase();
  const L = layout(text, style, maxWidth);
  const bg = style.bg, bpad = bgPad(style);
  const sh = style.shadow, gl = style.glow;
  const margin = textMargin(style, o.highlightBg) + Math.ceil(o.room ?? 0); // room: the lift of a reveal, so a unit below its place is not cut off
  const textH = L.lh * (L.lines.length - 1) + L.glyphH;
  const W = Math.ceil(L.width + 2 * margin + 2), H = Math.ceil(textH + 2 * margin + 2);
  const cv = createCanvas(W, H);
  const ctx = cv.getContext("2d");
  if (bg) {
    const r = bg.radius !== undefined ? Number(bg.radius) * style.k : 0.2 * style.size;
    ctx.fillStyle = css(bg.color ?? "#000000aa");
    ctx.beginPath();
    ctx.roundRect(margin - bpad, margin - bpad, L.width + 2 * bpad, textH + 2 * bpad, r);
    ctx.fill();
  }
  ctx.font = style.css;
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  let fill: any = style.fill;
  if (style.gradient) {
    const g = style.gradient, ang = ((Number(g.angle ?? 90) - 90) * Math.PI) / 180;
    const cx = W / 2, cy = H / 2, rx = (Math.cos(ang) * L.width) / 2, ry = (Math.sin(ang) * textH) / 2;
    const grad = ctx.createLinearGradient(cx - rx, cy - ry, cx + rx, cy + ry);
    const cols: any[] = g.colors ?? ["#ffffff", "#888888"];
    cols.forEach((c, i) => grad.addColorStop(cols.length === 1 ? 0 : i / (cols.length - 1), css(c)));
    fill = grad;
  }
  const hlC = o.highlightColor ? css(o.highlightColor) : null;
  const hlBg = o.highlightBg ? css(o.highlightBg) : null;
  // collect glyph runs once, then draw passes (shadow/glow -> stroke -> fill)
  const runs: { s: string; x: number; y: number; color: any; word: Word; a?: number; dy?: number; clip?: [number, number] }[] = [];
  let unitAt = 0;
  let charsLeft = o.visibleChars ?? null;
  L.lines.forEach((line, li) => {
    const ox = style.align === "left" ? margin : style.align === "right" ? margin + L.width - line.w : margin + (L.width - line.w) / 2;
    const y = margin + li * L.lh + L.asc;
    for (const w of line.words) {
      if (o.visibleWords != null && w.i >= o.visibleWords) continue;
      let s = w.text;
      if (charsLeft !== null) {
        if (charsLeft <= 0) break;
        const ch = [...w.text];
        s = ch.slice(0, charsLeft).join("");
        charsLeft -= ch.length + (w.more ? 0 : 1);
      }
      let color = fill;
      if (o.activeWord != null && w.i === o.activeWord) {
        if (hlBg) {
          const p = 0.12 * style.size;
          ctx.fillStyle = hlBg;
          ctx.beginPath();
          ctx.roundRect(ox + w.x - p * 1.5, y - L.asc - p * 0.6, w.w + p * 3, L.glyphH + p * 1.2, 0.25 * style.size);
          ctx.fill();
        }
        if (hlC) color = hlC;
      }
      if (o.units?.unit === "grapheme") {
        // a word whose graphemes are all in one state is drawn as the plain word (a settled reveal is the static text). Otherwise a word of a joining or
        // right-to-left script is shaped whole and each grapheme shows its band of it (letter spacing draws a word letter by letter, left to right, so not then);
        // any other word draws each grapheme alone, placed by the width of what precedes it, so its outline and glow are whole
        const gs = graphemes(s), sts = gs.map(() => o.units!.states[unitAt++] ?? { a: 1, dy: 0 });
        if (sts.every((u) => u.a === sts[0].a && u.dy === sts[0].dy)) runs.push({ s, x: ox + w.x, y, color, word: w, ...sts[0] });
        else if (SHAPED.test(s) && !style.letterSpacing) {
          graphemeBands(style, gs, ox + w.x).forEach((clip, j) => runs.push({ s, x: ox + w.x, y, color, word: w, ...sts[j], clip }));
        } else gs.forEach((g, j) => runs.push({ s: g, x: ox + w.x + (j ? measure(style, gs.slice(0, j).join("")) + style.letterSpacing : 0), y, color, word: w, ...sts[j] }));
      } else if (o.units) { const st = o.units.states[w.i] ?? { a: 1, dy: 0 }; runs.push({ s, x: ox + w.x, y, color, word: w, a: st.a, dy: st.dy }); }
      else runs.push({ s, x: ox + w.x, y, color, word: w });
    }
  });
  const drawRuns = (mode: "fill" | "stroke", colorOverride?: string) => {
    for (const r of runs) {
      if (r.a === 0) continue;
      ctx.globalAlpha = r.a ?? 1;
      if (mode === "fill") ctx.fillStyle = colorOverride ?? r.color; else ctx.strokeStyle = colorOverride ?? style.strokeC!;
      const ry = r.y + (r.dy ?? 0);
      if (r.clip) { ctx.save(); ctx.beginPath(); ctx.rect(Math.max(0, r.clip[0]), 0, Math.min(W, r.clip[1]) - Math.max(0, r.clip[0]), H); ctx.clip(); }
      if (style.letterSpacing && [...r.s].length > 1) { // a word of a reveal is spaced like any other word: its letters one by one
        let x = r.x;
        for (const ch of r.s) { mode === "fill" ? ctx.fillText(ch, x, ry) : ctx.strokeText(ch, x, ry); x += ctx.measureText(ch).width + style.letterSpacing; }
      } else mode === "fill" ? ctx.fillText(r.s, r.x, ry) : ctx.strokeText(r.s, r.x, ry);
      if (r.clip) ctx.restore();
    }
    ctx.globalAlpha = 1;
  };
  ctx.lineWidth = style.strokeW * 2;
  if (gl) {
    ctx.save(); ctx.shadowColor = gl.color; ctx.shadowBlur = gl.blur;
    drawRuns("fill", gl.color); drawRuns("fill", gl.color);
    ctx.restore();
  }
  if (sh) {
    ctx.save(); ctx.shadowColor = sh.color; ctx.shadowBlur = sh.blur; ctx.shadowOffsetX = sh.x; ctx.shadowOffsetY = sh.y;
    if (style.strokeW) drawRuns("stroke"); else drawRuns("fill");
    ctx.restore();
  }
  if (style.strokeW) drawRuns("stroke");
  drawRuns("fill");
  return cv;
}

export const maxWidthPx = (c: Dict, W0: number, k: number, d = "88%") => parseLen(c.max_width ?? d, W0) * k;
