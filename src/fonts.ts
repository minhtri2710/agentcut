// Font resolution on top of Skia's system font manager (@napi-rs/canvas GlobalFonts).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { C, canvasLoaded, queueFontDir } from "./canvas.ts";
import { EditError, FONT_FILE, suggest } from "./model.ts";
import { own } from "./own.ts";
import { ensureDir, writeFile } from "./safe-write.ts";
import { userCache } from "./user-cache.ts";

const WEIGHTS: Record<string, number> = {
  thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300, regular: 400, normal: 400, book: 400, roman: 400,
  medium: 500, semibold: 600, demibold: 600, bold: 700, extrabold: 800, ultrabold: 800, heavy: 800, black: 900, ultra: 900,
};
const SANS = ["Arial", "Helvetica Neue", "Helvetica", "Segoe UI", "Noto Sans", "DejaVu Sans", "Liberation Sans", "Roboto"];
// Han text with no font of its own takes the Simplified Chinese forms (SC first: it also has kana), then Japanese, then Korean (Hangul).
// shortcut: no per-language glyph forms by default; give `font` the regional family (e.g. Hiragino Sans, Apple SD Gothic Neo) to get them
const CJK = ["Hiragino Sans GB", "Heiti SC", "Heiti TC", "Noto Sans CJK SC", "Microsoft YaHei", "Hiragino Sans", "Noto Sans CJK JP", "Yu Gothic",
  "Apple SD Gothic Neo", "Noto Sans CJK KR", "Malgun Gothic"];
const EMOJI = ["Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla"];
const DEFAULTS = ["Arial", "Helvetica Neue", "Segoe UI", "Noto Sans", "DejaVu Sans", "Liberation Sans"];

let familyMap: Map<string, string> | null = null; // lower -> canonical
let familyMapFromSkia = false;
const registered = new Set<string>();
const listFile = () => join(userCache(), "font-families.json");
const SYS_DIRS = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", join(homedir(), "Library/Fonts"),
  "/usr/share/fonts", "/usr/local/share/fonts", join(homedir(), ".fonts"), join(homedir(), ".local/share/fonts"), "C:/Windows/Fonts"];
const sig = () => [...SYS_DIRS, ...registered].map((d) => { try { return `${d}:${statSync(d).mtimeMs}`; } catch { return ""; } }).join("|");

/** Family names. Uses Skia when it is loaded (and refreshes the cache), otherwise a cache file (no Skia load). */
function families(): Map<string, string> {
  if (familyMap && (familyMapFromSkia || !canvasLoaded())) return familyMap;
  if (canvasLoaded()) {
    familyMap = new Map();
    for (const f of C().GlobalFonts.families as any[]) familyMap.set(f.family.toLowerCase(), f.family);
    familyMapFromSkia = true;
    // 0700, not the umask default: the vision helper refuses a group-writable cache dir; never follow a symlinked cache dir
    try {
      const file = listFile(), dir = dirname(file);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) mkdirSync(dir, { recursive: true, mode: 0o700 });
      else if (!st.isDirectory()) throw new Error("cache dir is not a plain directory");
      ensureDir(dir, dir);
      writeFile(file, JSON.stringify({ sig: sig(), families: [...familyMap.values()] }), dir);
    } catch { /* cache is optional */ }
    return familyMap;
  }
  try {
    const c = JSON.parse(readFileSync(listFile(), "utf8"));
    if (c.sig === sig()) { familyMap = new Map(c.families.map((f: string) => [f.toLowerCase(), f])); return familyMap; }
  } catch { /* no cache yet */ }
  return (familyMap = new Map()); // unknown: callers treat an empty map as "cannot check"
}
export function refreshFonts() { familyMap = null; familyMapFromSkia = false; cache.clear(); }
export const fontsKnown = () => families().size > 0;

export function registerFontDir(dir: string) {
  if (registered.has(dir) || !existsSync(dir)) return;
  registered.add(dir);
  queueFontDir(dir);
  refreshFonts();
}


export interface FontSpec { family: string; weight: number; italic: boolean; stack: string[] }

/** A Map that keeps the `max` most recently used entries (a long-running server sees unbounded keys: font specs, characters). */
class Recent<K, V> extends Map<K, V> {
  constructor(private max: number) { super(); }
  override get(k: K) { const v = super.get(k); if (v !== undefined) { super.delete(k); super.set(k, v); } return v; }
  override set(k: K, v: V) { super.delete(k); super.set(k, v); if (this.size > this.max) super.delete(this.keys().next().value!); return this; }
}

const cache = new Recent<string, FontSpec>(512);
export function resolveFont(spec: string | undefined | null, weight?: number | string, italic?: boolean): FontSpec {
  const key = `${spec}|${weight}|${italic}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const fam = families();
  let family: string | undefined, w = 400, it = !!italic, unregistered = false;
  if (!spec) {
    family = DEFAULTS.map((d) => fam.get(d.toLowerCase())).find(Boolean) ?? [...fam.values()][0];
    w = 700;
  } else if (FONT_FILE.test(spec) && existsSync(spec)) {
    // the path hash keeps two files with the same name apart
    const alias = `agentcut-${basename(spec).replace(/\W+/g, "-")}-${createHash("sha1").update(resolve(spec)).digest("hex").slice(0, 8)}`;
    if (canvasLoaded()) { if (!fam.has(alias.toLowerCase())) { C().GlobalFonts.registerFromPath(spec, alias); refreshFonts(); } } else unregistered = true;
    family = alias;
  } else {
    const words = spec.trim().split(/\s+/);
    // longest family prefix wins; remaining words are style tokens
    for (let n = words.length; n > 0 && !family; n--) {
      const f = fam.get(words.slice(0, n).join(" ").toLowerCase());
      if (!f) continue;
      const rest = words.slice(n).map((x) => x.toLowerCase().replace(/[-_]/g, ""));
      if (rest.every((r) => own(WEIGHTS, r) !== undefined || r === "italic" || r === "oblique")) {
        family = f;
        for (const r of rest) { const rw = own(WEIGHTS, r); if (rw !== undefined) w = rw; else it = true; }
      }
    }
    if (!family) {
      const s = suggest(spec, [...fam.values()]);
      throw new EditError(`font '${spec}' not found`, "font_not_found", `${s ? `did you mean '${s}'? ` : ""}list the installed fonts to find the name, or pass a .ttf path`);
    }
  }
  if (weight !== undefined && weight !== null) w = typeof weight === "number" ? weight : own(WEIGHTS, String(weight).toLowerCase()) ?? (Number(weight) || 400);
  const have = (names: string[]) => names.filter((s) => fam.has(s.toLowerCase()) && s !== family);
  const stack = [family!, ...have(SANS), ...EMOJI.filter((s) => fam.has(s.toLowerCase())), ...have(CJK)]; // emoji first: symbols both have keep the colour glyph; the emoji fonts have no Han, kana or Hangul
  const out = { family: family!, weight: w, italic: it, stack };
  if (!unregistered) cache.set(key, out); // an alias not yet registered with Skia must be resolved again once it is
  return out;
}

export function cssFont(f: FontSpec, size: number): string {
  return `${f.italic ? "italic " : ""}${f.weight} ${Math.max(1, size).toFixed(2)}px ${f.stack.map((s) => `"${s}"`).join(", ")}`;
}

// Glyph coverage: drawn in `family` alone, a glyph the family lacks looks exactly like U+FFFF (a noncharacter no font maps): its .notdef
// box, or nothing. Widths cannot tell them apart (a CJK font's .notdef is as wide as its ideographs).
const PROBE = 64;
let probeCtx: any = null;
const covCache = new Recent<string, boolean>(8192), notdefInk = new Recent<string, Buffer>(32); // a notdef picture is 16 KB
const SKIP_GLYPH = /^[\s\p{Cc}\p{Default_Ignorable_Code_Point}]$/u;
/** Whether `ch` (one code point) is drawn to see if the font has it; missingChars and api.ts's decision to load Skia share this. */
export const needsProbe = (ch: string) => !(/^[\x20-\x7e]$/.test(ch) || SKIP_GLYPH.test(ch));
const ink = (family: string, ch: string) => {
  probeCtx ??= C().createCanvas(PROBE, PROBE).getContext("2d");
  probeCtx.clearRect(0, 0, PROBE, PROBE);
  probeCtx.font = `400 40px "${family}"`;
  probeCtx.fillText(ch, 4, 48);
  return Buffer.from(probeCtx.getImageData(0, 0, PROBE, PROBE).data.buffer);
};
export function missingChars(family: string, text: string): string {
  if (!canvasLoaded()) return "";
  let miss = "";
  for (const ch of new Set([...text])) {
    if (!needsProbe(ch)) continue;
    const k = `${family}|${ch}`;
    let ok = covCache.get(k);
    if (ok === undefined) {
      let none = notdefInk.get(family);
      if (!none) notdefInk.set(family, (none = ink(family, "\uffff")));
      ok = !ink(family, ch).equals(none);
      covCache.set(k, ok);
    }
    if (!ok) miss += ch;
  }
  return miss;
}

/** Validation helper: error if the font is unknown; `fallback` names the stack fonts that draw glyphs the font lacks, `uncovered` the
 *  characters no font of the stack has (they draw as empty boxes). */
type FontCheck = { error?: string; hint?: string; fallback?: string; uncovered?: string };
const checkMemo = new Map<string, FontCheck>();
/** Memoized: validation runs before and after every batch with mostly the same texts. */
export function fontCheck(font: string | undefined, text: string) {
  if (!fontsKnown()) return {};
  const key = `${font ?? ""}\u0000${text}`;
  let r = checkMemo.get(key);
  if (!r) { r = fontCheckRaw(font, text); if (checkMemo.size > 5000) checkMemo.clear(); checkMemo.set(key, r); }
  return r;
}
function fontCheckRaw(font: string | undefined, text: string): FontCheck {
  try {
    const f = resolveFont(font);
    const miss = missingChars(f.family, text.replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u20e3/gu, ""));
    if (!miss) return {};
    const fallbacks = new Set<string>();
    let uncovered = "";
    for (const ch of miss) { const fb = f.stack.slice(1).find((s) => !missingChars(s, ch)); if (fb) fallbacks.add(fb); else uncovered += ch; }
    return { ...(fallbacks.size ? { fallback: [...fallbacks].join(", ") } : {}), ...(uncovered ? { uncovered } : {}) };
  } catch (e: any) {
    return { error: e.message, hint: e.hint };
  }
}

/** Pick the first candidate font that has every glyph of text (used for caption defaults). */
export function firstCovering(cands: string[], text: string): string | undefined {
  const have: { name: string; miss: string[] }[] = [];
  for (const name of cands) {
    try { have.push({ name, miss: [...missingChars(resolveFont(name).family, text)] }); } catch { /* not installed */ }
  }
  // a char no candidate has (an emoji, a CJK char) is no reason to skip one: it falls through the font stack whichever is chosen
  const none = new Set(have.length ? have[0].miss.filter((ch) => have.every((h) => h.miss.includes(ch))) : []);
  return have.find((h) => h.miss.every((ch) => none.has(ch)))?.name;
}

export function listFonts(query = "", limit = 60) {
  const q = query.toLowerCase().split(/\s+/).filter(Boolean);
  const out: { name: string; family: string; weight: number; style: string }[] = [];
  for (const f of C().GlobalFonts.families as any[]) {
    for (const s of f.styles) {
      const wname = Object.entries(WEIGHTS).find(([, v]) => v === s.weight)?.[0] ?? String(s.weight);
      const name = `${f.family} ${wname[0].toUpperCase()}${wname.slice(1)}${s.style === "italic" ? " Italic" : ""}`;
      if (q.every((w) => name.toLowerCase().includes(w))) out.push({ name, family: f.family, weight: s.weight, style: s.style });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out.slice(0, limit);
}
