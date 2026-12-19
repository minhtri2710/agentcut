// Motion compositions: a named, parameterised build of ordinary layers (text with a staggered reveal, shapes and images with spring keyframes) inside one compound clip.
// A composition is data: {name, params}. Its params are checked here (unknown, missing, mistyped and out-of-range ones are refused), and building is a pure function of the
// params, the canvas size, the clip length and the clip id, so the same params always give the same layers and ids (`<id>_<layer>`). Nothing in a param is ever run.
import { createHash } from "node:crypto";
import { EditError, parseColor, parseLen, suggest, type Dict } from "./model.ts";
import { own } from "./own.ts";
import { edgesOf, ringPx, safeMargin, safeWidth } from "./safe-area.ts";
import { loadCanvas } from "./canvas.ts";
import { TEXT_PRESETS } from "./presets.ts";
import { REVEAL_DEFAULTS } from "./anim.ts";

// text.ts loads Skia as it is imported, and most edits never draw: it is imported when a composition is built (it measures text), never when this module is
let T: typeof import("./text.ts");
type Param =
  | { type: "text"; max: number; required?: boolean; doc: string }
  | { type: "number"; min: number; max: number; default: number; doc: string }
  | { type: "color"; default: string; doc: string }
  | { type: "enum"; values: readonly string[]; default: string; doc: string }
  | { type: "path"; required: true; doc: string };

interface Ctx { W: number; H: number; D: number; id: string; params: Dict; asset?: string }
interface Composition { doc: string; track: string; duration: number; params: Record<string, Param>; build: (c: Ctx) => Dict[] }

const UNITS = ["grapheme", "word"] as const;
const mn = (c: Ctx) => Math.min(c.W, c.H);
const layer = (c: Ctx, name: string, f: Dict): Dict => ({ id: `${c.id}_${name}`, start: 0, duration: c.D, ...f });
const r2 = (x: number) => Math.round(x * 100) / 100;
const spring = (to: number, from: number, at = 0, len = 0.7): [number, number, string?][] => [[at, from], [at + len, to, "spring_out"]];

/** the staggered reveal a text layer gets: it must have finished, with a tail of hold, before the clip ends */
function revealOf(text: string, unit: "grapheme" | "word", stagger: number, c: Ctx, from = 0): Dict {
  const n = T.revealCount(text, unit), spec = { ...REVEAL_DEFAULTS, unit, stagger };
  const done = from + (n - 1) * stagger + spec.duration;
  if (done > c.D - 0.3 + 1e-9) throw new EditError(`the reveal of ${n} ${unit}s needs ${r2(done)} s and the clip is ${r2(c.D)} s long`, "bad_param",
    `lower stagger (${r2(Math.max(0.01, (c.D - 0.3 - from - spec.duration) / Math.max(1, n - 1)))} s fits), use unit 'word', shorten the text or lengthen the clip (at least ${r2(done + 0.3)} s)`);
  return { unit, stagger };
}

export const COMPOSITIONS: Record<string, Composition> = {
  kinetic_title: {
    doc: "a title whose letters (or words) rise into place one after another with a spring, then hold and fade",
    track: "text", duration: 3,
    params: {
      text: { type: "text", max: 200, required: true, doc: "the title" },
      unit: { type: "enum", values: UNITS, default: "grapheme", doc: "reveal letter by letter (grapheme: a letter with its marks is one) or word by word" },
      stagger: { type: "number", min: 0.01, max: 0.5, default: 0.05, doc: "seconds between one unit and the next" },
      color: { type: "color", default: "#ffffff", doc: "text colour" },
      outline: { type: "color", default: "#000000", doc: "outline colour" },
      position: { type: "enum", values: ["top", "center", "bottom"], default: "center", doc: "where the title sits; top and bottom keep clear of the platform UI zones (9:16: top 10%, bottom 20%)" },
      size: { type: "number", min: 0, max: 400, default: 0, doc: "font size in px (0: 9% of the short side)" },
    },
    build(c) {
      const p = c.params, text = String(p.text), base = TEXT_PRESETS.title_bold.make(text), size = p.size || Math.round(mn(c) * 0.09);
      const { enter, exit, uppercase, ...style } = base;
      void enter; void exit; void uppercase;
      return [layer(c, "title", { type: "text", text, ...style, font_size: size, color: p.color, stroke: { color: p.outline, width: Math.max(2, Math.round(size / 11)) },
        position: p.position, ...(p.position === "center" ? {} : { margin: safeMargin(c.W, c.H, edgesOf(p.position), 6) }), reveal: revealOf(text, p.unit, p.stagger, c), exit: { type: "fade", duration: 0.4 } })];
    },
  },
  photo_reveal: {
    doc: "a photo springs in tilted, with a sticker caption that pops in word by word beneath it",
    track: "overlay", duration: 3.5,
    params: {
      src: { type: "path", required: true, doc: "the image file" },
      caption: { type: "text", max: 60, doc: "the sticker under the photo (empty: none)" },
      frame: { type: "color", default: "#ffffff", doc: "photo border colour" },
      tilt: { type: "number", min: -20, max: 20, default: -4, doc: "resting angle in degrees" },
    },
    build(c) {
      const p = c.params, { W, H } = c, ph = Math.round(Math.min(H * 0.55, W * 0.72 * 1.25)), pw = Math.round(ph * 0.8), cy = Math.round(H * 0.44);
      const out: Dict[] = [layer(c, "photo", { type: "image", asset: c.asset, fit: "cover", size: [pw, ph], x: "50%", y: cy, radius: 36,
        border: { color: p.frame, width: Math.max(6, Math.round(mn(c) * 0.011)) }, shadow: { color: "#00000077", y: 14, blur: 36 },
        keyframes: { scale: spring(1, 0.55), rotation: spring(p.tilt, p.tilt - 8), opacity: [[0, 0], [0.25, 1, "ease_out"]] }, exit: { type: "fade", duration: 0.4 } })];
      const cap = String(p.caption ?? "").trim();
      if (cap) {
        const size = Math.round(mn(c) * 0.06), from = 0.5, st = TEXT_PRESETS.sticker.make(cap), { enter, exit, ...style } = st;
        void enter; void exit;
        out.push(layer(c, "caption", { type: "text", text: cap, ...style, font_size: size, start: from, duration: r2(c.D - from), x: "50%", y: Math.round(cy + ph / 2 + size * 1.9),
          reveal: revealOf(cap, "word", 0.12, { ...c, D: c.D - from }), exit: { type: "fade", duration: 0.4 } }));
      }
      return out;
    },
  },
  lower_third: {
    doc: "a name and a role at the bottom left: an accent bar grows, the name rises letter by letter, the role follows word by word",
    track: "text", duration: 4,
    params: {
      name: { type: "text", max: 40, required: true, doc: "the name" },
      role: { type: "text", max: 60, doc: "the line under the name (empty: none)" },
      accent: { type: "color", default: "#FFD60A", doc: "bar and role colour" },
    },
    build(c) {
      const p = c.params, { W, H } = c, edges = edgesOf("bottom_left"), pad = 12, role = String(p.role ?? "").trim(), name = String(p.name);
      const margin = safeMargin(W, H, edges, 6).split(" "), mx = parseLen(margin[0], mn(c), 0), my = parseLen(margin[1] ?? margin[0], mn(c), 0);
      const bar = Math.max(8, Math.round(mn(c) * 0.009)), gap = Math.round(mn(c) * 0.02), left = mx + bar + gap;
      const avail = Math.floor((parseFloat(safeWidth(W, H, left, ringPx({ font_size: 60, background: { padding: pad } }, W, H))) / 100) * W);
      const longest = (s: string) => Math.max(1, ...s.split("\n").map((l) => [...l].length));
      const fit = (s: string, want: number) => Math.max(26, Math.min(Math.round(want), Math.floor(avail / (longest(s) * 0.66))));
      const ns = fit(name, mn(c) * 0.055), rs = fit(role, mn(c) * 0.034);
      // the height of a box is what its text really takes once wrapped to the available width (explicit new lines too), so a second line grows the box and the name above it moves up, never under it
      const nameFont = TEXT_PRESETS.lower_third.make(name).font;
      const boxH = (txt: string, s: number) => { const st = new T.TextStyle({ font: nameFont, font_size: s, background: { padding: pad } }, 1, mn(c)), L = T.layout(txt, st, avail); return Math.ceil(L.lh * (L.lines.length - 1) + L.glyphH) + 2 * pad; };
      const rh = role ? boxH(role, rs) : 0, nameY = my + rh + (role ? 6 : 0);
      const text = (nm: string, s: number, txt: string, y: number, f: Dict) => layer(c, nm, { type: "text", text: txt, font_size: s, position: "bottom_left", align: "left", max_width: avail,
        margin: `${left}px ${y}px`, background: { color: "#000000b0", padding: pad, radius: 8 }, exit: { type: "fade", duration: 0.4 }, ...f });
      const nameStyle = TEXT_PRESETS.lower_third.make(name);
      const out: Dict[] = [layer(c, "bar", { type: "shape", shape: "rect", fill: p.accent, size: [bar, nameY - my + boxH(name, ns)], position: "bottom_left", margin: `${mx}px ${my}px`,
        keyframes: { scale_y: spring(1, 0, 0, 0.6) }, exit: { type: "fade", duration: 0.4 } })];
      out.push(text("name", ns, name, nameY, { font: nameStyle.font, color: "white", reveal: revealOf(name, "grapheme", 0.03, c, 0.15), start: 0.15, duration: r2(c.D - 0.15) }));
      if (role) out.push(text("role", rs, role, my, { font: nameStyle.font, color: p.accent, reveal: revealOf(role, "word", 0.1, c, 0.35), start: 0.35, duration: r2(c.D - 0.35) }));
      return out;
    },
  },
};

export const compositionNames = () => Object.keys(COMPOSITIONS);
export function compositionOf(name: unknown): Composition {
  const d = own(COMPOSITIONS, name);
  if (!d) { const s = suggest(String(name), compositionNames()); throw new EditError(`unknown composition '${name}'`, "bad_composition", `${s ? `did you mean '${s}'? ` : ""}compositions: ${compositionNames().join(", ")}`); }
  return d;
}

/** The params a call gave, checked against the composition's table and completed with its defaults. A path is returned as given (the op imports it). */
export function checkParams(name: string, given: unknown): Dict {
  const def = compositionOf(name);
  if (given === undefined || given === null) given = {};
  if (typeof given !== "object" || Array.isArray(given)) throw new EditError("params must be an object", "bad_param", `params for ${name}: ${Object.keys(def.params).join(", ")}`);
  const g = given as Dict, out: Dict = {};
  for (const k of Object.keys(g)) if (!Object.hasOwn(def.params, k)) {
    const s = suggest(k, Object.keys(def.params));
    throw new EditError(`${name} has no param '${k}'`, "bad_param", s ? `did you mean '${s}'?` : `params: ${Object.keys(def.params).join(", ")}`);
  }
  for (const [k, d] of Object.entries(def.params)) {
    const v = g[k];
    if (v === undefined || v === null) {
      if ("required" in d && d.required) throw new EditError(`${name} needs the param '${k}' (${d.doc})`, "missing_param", `params: {"${k}": ...}`);
      if ("default" in d) out[k] = d.default;
      continue;
    }
    const bad = (why: string) => new EditError(`param '${k}' ${why}`, "bad_param", d.doc);
    switch (d.type) {
      case "text": case "path":
        if (typeof v !== "string") throw bad("must be a string");
        if (d.type === "text" && [...v].length > d.max) throw bad(`is ${[...v].length} characters; the most is ${d.max}`);
        if (!v.trim() && "required" in d && d.required) throw bad("must not be empty");
        break;
      case "number": if (typeof v !== "number" || !Number.isFinite(v) || v < d.min || v > d.max) throw bad(`must be a number from ${d.min} to ${d.max}`); break;
      case "color": parseColor(v); break;
      case "enum": if (!d.values.includes(v)) throw bad(`must be one of ${d.values.join(", ")}`); break;
    }
    out[k] = v;
  }
  return out;
}

/** Params that show a composition at its best in the library still: a made-up name and caption (the picture is the one the caller gives). */
export function sampleParams(name: string, src: string): Dict {
  const s: Record<string, Dict> = { kinetic_title: { text: "Spring in" }, photo_reveal: { src, caption: "Hello" }, lower_third: { name: "Alex Morgan", role: "Host" } };
  return checkParams(name, s[name]);
}

/** The nested tracks of a composition: a pure function of what it is given. */
export async function buildComposition(name: string, params: Dict, ctx: { W: number; H: number; D: number; id: string; asset?: string }): Promise<Dict[]> {
  await loadCanvas();
  T ??= await import("./text.ts");
  const def = compositionOf(name), layers = def.build({ ...ctx, params });
  if (!(ctx.D > 0.5)) throw new EditError(`${name} needs a clip of at least 0.5 s (got ${r2(ctx.D)} s)`, "bad_param", "lengthen it");
  return [{ id: "layers", kind: "video", clips: layers }];
}

/** what a composition's layers were when it was built: a hand edit to them changes it */
export const digestOf = (tracks: unknown) => createHash("sha1").update(JSON.stringify(tracks)).digest("hex").slice(0, 16);
