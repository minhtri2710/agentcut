// Colour grading + colour-space / HDR-to-BT.709 conversion chains. Imports only own.ts and parse.ts.
import { own } from "./own.ts";
import { type Dict, EditError, isNum } from "./parse.ts";

export type Grade = Record<string, any>;
type Rgb = [number, number, number];
type Pts = [number, number][];

const HSL_RANGES: Record<string, string> = { reds: "r", yellows: "y", greens: "g", cyans: "c", blues: "b", magentas: "m", all: "a" };

const VINTAGE: Grade = {
  curves: { r: [[0, 0.11], [0.42, 0.51], [1, 0.95]], g: [[0, 0], [0.5, 0.48], [1, 1]], b: [[0, 0.22], [0.49, 0.44], [1, 0.8]] },
  saturation: 0.85,
};
/** Base looks; FILM_STOCKS are the film-stock looks. A grade names either in `look`. */
const BASE_LOOKS: Record<string, Grade> = {
  warm: { lift: [0.08, 0.02, -0.08], gamma: [0.05, 0, -0.05], saturation: 1.1 },
  cool: { lift: [-0.06, 0, 0.08], gamma: [-0.04, 0, 0.06] },
  vintage: VINTAGE,
  bw: { saturation: 0, contrast: 1.15 },
  cinematic: { contrast: 1.12, saturation: 0.9, lift: [-0.05, 0, 0.06], gain: [0.06, 0, -0.04] },
  teal_orange: { lift: [-0.1, 0, 0.1], gain: [0.1, 0, -0.1], saturation: 1.15 },
  vivid: { saturation: 1.35, contrast: 1.08 },
  fade: { curves: { master: [[0, 0.08], [1, 0.92]] }, saturation: 0.85 },
  moody: { contrast: 1.15, exposure: -0.15, saturation: 0.75, lift: [0, 0, 0.05], gamma: [0, 0, 0.03] },
  pastel: { saturation: 0.7, curves: { master: [[0, 0.15], [1, 1]] } },
};
const FILM_STOCKS: Record<string, Grade> = {
  // film stocks, as grades of their look (not measured emulations): warm golden consumer film, soft portrait film, saturated slide film,
  // tungsten cinema film under daylight, the silver-retaining bleach bypass, rich-red slide film
  kodak_gold: { temperature: 0.25, lift: [0.03, 0.02, 0], gain: [0.06, 0.03, -0.06], saturation: 1.12, curves: { master: [[0, 0.04], [0.5, 0.53], [1, 0.98]] } },
  portra: { contrast: 0.92, saturation: 0.85, gamma: [0.03, 0.01, -0.02], curves: { master: [[0, 0.05], [0.5, 0.52], [1, 0.97]] }, hsl: { greens: { hue: -8, saturation: -0.15 } } },
  velvia: { contrast: 1.15, saturation: 1.45, lift: [-0.02, 0, 0.03], hsl: { greens: { saturation: 0.2 }, blues: { saturation: 0.2 } } },
  cinestill: { temperature: -0.35, contrast: 1.08, lift: [-0.04, 0.02, 0.1], gain: [0.02, 0.01, 0], hsl: { reds: { saturation: 0.15 } } },
  bleach_bypass: { contrast: 1.35, saturation: 0.45, curves: { master: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] } },
  kodachrome: { contrast: 1.18, saturation: 1.2, gamma: [0.02, 0, -0.02], hsl: { reds: { saturation: 0.2 }, blues: { saturation: 0.1, lightness: -0.05 } } },
};
export const LOOKS: Record<string, Grade> = { ...BASE_LOOKS, ...FILM_STOCKS };
/** The look names for the docs: the base looks, then the film stocks, joined by `sep`. */
export function looksDoc(sep: string) { return `${Object.keys(BASE_LOOKS).join(sep)}, film stocks ${Object.keys(FILM_STOCKS).join(sep)}`; }

/** Same shape as the schema.ts field tables: [allowed json types, doc]. */
export const GRADE_FIELDS: Record<string, [string[], string]> = {
  look: [["string"], `preset grade as a base (explicit fields override it): ${looksDoc("|")}`],
  exposure: [["number"], "stops -3..3 (0)"],
  contrast: [["number"], "0..3 (1)"],
  saturation: [["number"], "0..3 (1; 0 = black & white)"],
  vibrance: [["number"], "-2..2 (0): boosts muted colours more than saturated ones"],
  temperature: [["number"], "-1..1 (0): + warmer (orange), - cooler (blue)"],
  tint: [["number"], "-1..1 (0): + magenta, - green"],
  lift: [["array"], "[r,g,b] -1..1 colour balance of the shadows"],
  gamma: [["array"], "[r,g,b] -1..1 colour balance of the midtones"],
  gain: [["array"], "[r,g,b] -1..1 colour balance of the highlights"],
  curves: [["object"], "{master|r|g|b: [[x,y],...]} 0..1 points, e.g. master [[0,0.05],[0.5,0.55],[1,1]]"],
  hsl: [["object"], "{reds|yellows|greens|cyans|blues|magentas|all: {hue -180..180, saturation -1..1, lightness -1..1}}"],
};

/** The grade's numbers: [lowest, highest, neutral] (the neutral value changes nothing). */
export const GRADE_RANGES: Record<string, [number, number, number]> = {
  exposure: [-3, 3, 0], contrast: [0, 3, 1], saturation: [0, 3, 1], vibrance: [-2, 2, 0], temperature: [-1, 1, 0], tint: [-1, 1, 0],
};
const isRgb = (v: unknown): v is Rgb => Array.isArray(v) && v.length === 3 && v.every((x) => isNum(x) && x >= -1 && x <= 1);
const isPts = (v: unknown): v is Pts => Array.isArray(v) && v.length >= 2 &&
  v.every((p) => Array.isArray(p) && p.length === 2 && p.every((x) => isNum(x) && x >= 0 && x <= 1)) &&
  v.every((p, i) => i === 0 || p[0] > v[i - 1][0]);

/** Value checks beyond field names/types (model.ts checks those). Returns [field path suffix, message]. */
export function gradeIssues(g: Grade): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, [lo, hi]] of Object.entries(GRADE_RANGES))
    if (k in g && !(isNum(g[k]) && g[k] >= lo && g[k] <= hi)) out.push([k, `${k} must be a number ${lo}..${hi}`]);
  for (const k of ["lift", "gamma", "gain"]) if (k in g && !isRgb(g[k])) out.push([k, `${k} must be [r, g, b] with each -1..1`]);
  if (g.curves && typeof g.curves === "object") for (const [ch, pts] of Object.entries(g.curves)) {
    if (!["master", "r", "g", "b"].includes(ch)) out.push([`curves.${ch}`, `unknown curve '${ch}' (master, r, g, b)`]);
    else if (!isPts(pts)) out.push([`curves.${ch}`, "curve must be >= 2 [x, y] points in 0..1 with increasing x"]);
  }
  if (g.hsl && typeof g.hsl === "object") for (const [range, adj] of Object.entries<any>(g.hsl)) {
    if (!own(HSL_RANGES, range)) { out.push([`hsl.${range}`, `unknown colour range '${range}' (${Object.keys(HSL_RANGES).join(", ")})`]); continue; }
    if (!adj || typeof adj !== "object") { out.push([`hsl.${range}`, "expected {hue, saturation, lightness}"]); continue; }
    for (const [k, v] of Object.entries(adj)) {
      const lim = k === "hue" ? 180 : 1;
      if (!["hue", "saturation", "lightness"].includes(k)) out.push([`hsl.${range}.${k}`, `unknown hsl field '${k}' (hue, saturation, lightness)`]);
      else if (!(isNum(v) && Math.abs(v) <= lim)) out.push([`hsl.${range}.${k}`, `${k} must be a number -${lim}..${lim}`]);
    }
  }
  return out;
}

const f4 = (x: number) => +x.toFixed(4);
const pts = (p: Pts) => `'${p.map(([x, y]) => `${f4(x)}/${f4(y)}`).join(" ")}'`;
const nz = (v: Rgb | undefined) => !!v && v.some((x) => x !== 0);

/** Grade -> FFmpeg filters, in grading order: exposure, white balance, lift/gamma/gain, curves, contrast/saturation, hsl, vibrance. */
export function gradeChain(color: Grade | undefined): string[] {
  if (!color || typeof color !== "object") return [];
  const g: Grade = { ...(own(LOOKS, color.look) ?? {}), ...color };
  const out: string[] = [];
  if (g.exposure) out.push(`exposure=exposure=${f4(g.exposure)}`);
  // ponytail: temperature is a fixed Kelvin mapping (+1 ~ 3500 K, -1 ~ 12000 K) via colortemperature with lightness kept
  if (g.temperature) out.push(`colortemperature=temperature=${Math.round(6500 * 2 ** (-0.9 * g.temperature))}:pl=1`);
  const t = Number(g.tint ?? 0) * 0.15, lift: Rgb = g.lift ?? [0, 0, 0], gain: Rgb = g.gain ?? [0, 0, 0];
  const gam: Rgb = [(g.gamma?.[0] ?? 0) + t, (g.gamma?.[1] ?? 0) - t, (g.gamma?.[2] ?? 0) + t];
  if (nz(lift) || nz(gam) || nz(gain)) {
    // tint is added on top of gamma, so the sum can leave colorbalance's -1..1 (ffmpeg refuses the filter)
    const kv = (p: string, v: Rgb) => ["r", "g", "b"].map((c, i) => (v[i] ? `${c}${p}=${f4(Math.max(-1, Math.min(1, v[i])))}` : "")).filter(Boolean);
    out.push("colorbalance=" + [...kv("s", lift), ...kv("m", gam), ...kv("h", gain)].join(":"));
  }
  if (g.curves) {
    const names: Record<string, string> = { master: "master", r: "red", g: "green", b: "blue" };
    const parts = Object.entries<Pts>(g.curves).map(([ch, p]) => `${names[ch]}=${pts(p)}`);
    if (parts.length) out.push("curves=" + parts.join(":"));
  }
  const eq = [["contrast", g.contrast], ["saturation", g.saturation]].filter(([, v]) => v !== undefined && v !== 1);
  if (eq.length) out.push("eq=" + eq.map(([k, v]) => `${k}=${f4(v)}`).join(":"));
  for (const [range, adj] of Object.entries<any>(g.hsl ?? {})) {
    const p = [`colors=${own(HSL_RANGES, range)}`];
    if (adj.hue) p.push(`hue=${f4(adj.hue)}`);
    if (adj.saturation) p.push(`saturation=${f4(adj.saturation)}`);
    if (adj.lightness) p.push(`intensity=${f4(adj.lightness)}`);
    if (p.length > 1) out.push("huesaturation=" + p.join(":"));
  }
  if (g.vibrance) out.push(`vibrance=intensity=${f4(g.vibrance)}`);
  return out;
}

// ------------------------------------------------------------------ colour spaces & HDR -> BT.709 conversion
/** The matrix names an asset's color_space may hold: the names ffprobe prints for a picture's matrix that this pipeline can convert to RGB.
 *  'unknown' and 'reserved' say the file names no matrix. Nothing else reaches an ffmpeg argument. */
export const COLOR_SPACES = ["gbr", "bt709", "fcc", "bt470bg", "smpte170m", "smpte240m", "bt2020nc"];
export const NO_MATRIX = ["unknown", "reserved"];
const SDR_CURVES = ["bt709", "smpte170m", "bt2020-10", "bt2020-12", "unknown"];
export const CONVERSIONS = ["pq", "pq+2020", "hlg", "hlg+2020", "sdr+2020"];

/** Conversion key to BT.709 for a picture with these primaries and transfer (undefined: none): PQ, HLG, and BT.2020 primaries with an SDR curve. */
export function conversionFor(primaries: string, transfer: string): string | undefined {
  const hdr = transfer === "smpte2084" ? "pq" : transfer === "arib-std-b67" ? "hlg" : undefined;
  if (hdr) return primaries === "bt2020" || primaries === "unknown" ? `${hdr}+2020` : hdr;
  return primaries === "bt2020" && SDR_CURVES.includes(transfer) ? "sdr+2020" : undefined;
}

/** FFmpeg filter chain converting PQ, HLG, or BT.2020 SDR to BT.709 in 16-bit planar RGB (shared by FrameSource and the vision helper). */
export function conversionChain(key: string): string[] {
  const [curve, wide] = key.split("+"), e = "(val/maxval)", lut = (x: string) => `lutrgb=r='${x}':g='${x}':b='${x}'`, luma = "rr=0.2627:rg=0.678:rb=0.0593:gr=0.2627:gg=0.678:gb=0.0593:br=0.2627:bg=0.678:bb=0.0593";
  const f = ["format=gbrp16le"];
  if (curve === "pq") { const p = `pow(${e},0.012683313515625)`; f.push(lut(`pow(max(${p}-0.8359375,0)/(18.8515625-18.6875*${p}),6.277394636015326)*10*maxval`)); }
  else if (curve === "hlg") f.push(lut(`if(lte(${e},0.5),${e}*${e}/3,(exp((${e}-0.55991073)/0.17883277)+0.28466892)/12)*maxval`), `split[a][b];[b]colorchannelmixer=${luma},${lut("pow(val/maxval,0.2)*maxval")}[g];[a][g]blend=all_mode=multiply`);
  else f.push(lut(`pow(${e},2.4)*maxval`));
  if (wide) f.push("colorchannelmixer=rr=1.660491:rg=-0.587641:rb=-0.072850:gr=-0.124550:gg=1.132900:gb=-0.008349:br=-0.018151:bg=-0.100579:bb=1.118730");
  f.push(lut(`pow(min(${e}/${curve === "sdr" ? 1 : 0.203},1),0.4166666667)*maxval`));
  return f;
}

const UNCONVERTED_TRANSFERS = ["linear", "log100", "log316", "smpte428", "vlog"];
const UNCONVERTED_PRIMARIES = ["smpte431", "smpte432", "vgamut"];
const namedMatrix = (colorSpace: string, convert: string | undefined) => (NO_MATRIX.includes(colorSpace) && convert?.endsWith("+2020") ? "bt2020nc" : colorSpace);

/** Warning for a video asset whose colours remain unconverted to BT.709 (undefined: converted or standard SDR). */
export function colourIssue(id: string, a: Dict | undefined): { field: string; message: string; hint: string } | undefined {
  if (a?.kind !== "video") return undefined;
  const { color_space: matrix, color_primaries: primaries, color_transfer: transfer } = a, hint = "convert the file to SDR BT.709 first (tone-map it with a video tool), then relink_asset to the copy";
  const left = "AgentCut does not convert these colours to BT.709, and the export is tagged BT.709, so they can look wrong";
  if (UNCONVERTED_TRANSFERS.includes(transfer)) return { field: "color_transfer", message: `'${id}' is tagged ${primaries}/${transfer}: ${left}`, hint };
  if (UNCONVERTED_PRIMARIES.includes(primaries)) return { field: "color_primaries", message: `'${id}' is tagged ${primaries}/${transfer}: its primaries are not converted to BT.709, and the export is tagged BT.709, so its colours can look wrong`, hint };
  const matrixName = NO_MATRIX.includes(matrix) ? "unnamed" : matrix;
  if ((transfer === "smpte2084" || transfer === "arib-std-b67") && namedMatrix(matrix, conversionFor(primaries, transfer)) !== "bt2020nc")
    return { field: "color_space", message: `'${id}' is ${transfer} with the ${matrixName} matrix: its curve is converted but read through that matrix, so the colours can look wrong`, hint };
  if ((primaries === "bt2020" || (matrix === "bt2020nc" && primaries === "unknown")) && !conversionFor(primaries, transfer))
    return { field: primaries === "bt2020" ? "color_transfer" : "color_primaries", message: `'${id}' is tagged ${primaries}/${transfer} with the ${matrixName} matrix: AgentCut has no conversion of that to BT.709, and the export is tagged BT.709, so its colours can look wrong`, hint };
  return undefined;
}

/** The matrix a YUV video picture is read with (undefined: decoder default BT.601; non-YUV pixel formats bypass matrix tagging). */
export function matrixFor(colorSpace: string, w: number, h: number, convert: string | undefined, pixFmt?: string): string | undefined {
  if (pixFmt !== undefined && !/^(?:yuv|nv\d|p[024]\d\d|yuyv|uyvy|yvyu|uyyvyy|ayuv|y21[02]|xv3[06]|vuya|vuyx)/.test(pixFmt)) return undefined;
  const name = namedMatrix(colorSpace, convert);
  if (COLOR_SPACES.includes(name)) return name;
  if (!NO_MATRIX.includes(colorSpace)) throw new EditError(`color_space ${JSON.stringify(colorSpace)} is not a matrix name`, "bad_media", `use one of: ${[...NO_MATRIX, ...COLOR_SPACES].join(", ")}`);
  return Math.min(w, h) >= 720 || Math.max(w, h) >= 1280 ? "bt709" : undefined;
}
