import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { FONT_FILE } from "./fonts.ts";
import type { Finding } from "./inspect.ts";
import { ffmpegVersion, HWACCEL, HW_DECODE_MIN } from "./media.ts";
import { EditError, round6, TEXTY, type Timeline } from "./model.ts";
import type { Layer, Renderer, TextSample } from "./render.ts";
import { checkDir, writeFile } from "./safe-write.ts";
import { VERSION } from "./version.ts";

export const reviewDigest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export function readReviewFile<T>(root: string, path: string): T | undefined {
  try {
    checkDir(root, dirname(path));
    if (lstatSync(path).isFile()) return JSON.parse(readFileSync(path, "utf8"));
  } catch { return undefined; }
}

export function writeReviewFile(root: string, path: string, data: string | Buffer): boolean {
  try { writeFile(path, data, root); return true; }
  catch (e) {
    if (!(e instanceof EditError && ["not_writable", "unsafe_path", "unsupported_fs"].includes(e.code))) throw e;
    return false;
  }
}

type Rect = [number, number, number, number];
const lin = Array.from({ length: 256 }, (_, n) => n <= 10 ? n / (255 * 12.92) : ((n / 255 + 0.055) / 1.055) ** 2.4);
const luma = (px: Uint8ClampedArray, i: number) => lin[px[i]] * 0.2126 + lin[px[i + 1]] * 0.7152 + lin[px[i + 2]] * 0.0722;
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const rounded = (n: number) => +n.toFixed(3);
const LIMIT = 80;

export function reviewFrameKey(r: Renderer) {
  const files = new Map<string, number[]>();
  const assets = new Map<string, Timeline["assets"][string]>();
  const file = (path: string) => {
    if (files.has(path)) return true;
    try {
      const s = statSync(path, { throwIfNoEntry: false });
      if (!s?.isFile()) return false;
      files.set(path, [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
      return true;
    } catch { return false; }
  };
  const tracks = (ts: Timeline["tracks"]): boolean => ts.filter((tr) => !tr.hidden && tr.kind !== "audio").every((tr) => tr.clips.every((c) => {
    if (c.enabled === false) return true;
    if (c.type === "lottie") return false;
    if (c.type === "compound") return tracks(c.tracks ?? []);
    if (c.type === "captions" && c.srt && !file(c.srt)) return false;
    if (TEXTY.has(c.type) && c.font && FONT_FILE.test(c.font) && !file(c.font)) return false;
    if (c.type !== "video" && c.type !== "image") return true;
    const a = r.tl.assets[c.asset], m = c._matte;
    if (!a || a.format === "concat" || (HWACCEL && c.type === "video" && (m?.w ?? a.width ?? 0) * (m?.h ?? a.height ?? 0) >= HW_DECODE_MIN)) return false;
    assets.set(c.asset, a);
    return file(a.path) && (!m || file(m.path)) && (c.filters ?? []).every((f: any) => f?.type !== "lut" || file(f.path));
  }));
  if (!tracks(r.tl.tracks)) return;
  return reviewDigest(["review-frames-v1", VERSION, process.platform, process.arch, assets.size ? ffmpegVersion() : null,
    r.W, r.H, r.tl.settings, r.tl.tracks, [...assets], [...files]]);
}

const inside = (cv: Canvas, [x, y, w, h]: Rect, pad = 0): Rect => {
  const x0 = Math.max(0, Math.floor(x - pad)), y0 = Math.max(0, Math.floor(y - pad));
  return [x0, y0, Math.min(cv.width, Math.ceil(x + w + pad)) - x0, Math.min(cv.height, Math.ceil(y + h + pad)) - y0];
};

function inspectText(cv: Canvas, selected: Map<string, { read: () => number | undefined; crop: Rect }>): TextSample {
  return (L, backing, glyphs, box, opacity) => {
    const crop = inside(cv, box, 4), [x, y, w, h] = crop;
    if (w <= 0 || h <= 0) return;
    const x0 = box[0] - x, y0 = box[1] - y;
    const ctx = cv.getContext("2d");
    const probe = createCanvas(w, h).getContext("2d");
    probe.drawImage(glyphs, x0, y0, box[2], box[3]);
    const mask = probe.getImageData(0, 0, w, h).data;
    probe.putImageData(ctx.getImageData(x, y, w, h), 0, 0);
    probe.globalAlpha = opacity;
    probe.drawImage(backing, x0, y0, box[2], box[3]);
    const under = probe.getImageData(0, 0, w, h).data;
    return () => {
      const drawn = ctx.getImageData(x, y, w, h).data;
      selected.set(L.c.id, { crop, read: () => {
        const final = ctx.getImageData(x, y, w, h).data, ratios: number[] = [];
        for (let i = 0; i < mask.length; i += 4) {
          if (mask[i + 3] < 224 || under[i + 3] !== 255 || final[i + 3] !== 255 ||
            final[i] !== drawn[i] || final[i + 1] !== drawn[i + 1] || final[i + 2] !== drawn[i + 2]) continue;
          ratios.push(contrast(luma(final, i), luma(under, i)));
        }
        if (ratios.length < 8) return;
        return ratios.sort((a, b) => a - b)[Math.floor(ratios.length * 0.2)];
      } });
    };
  };
}

const isFile = (p: string) => {
  try { return lstatSync(p, { throwIfNoEntry: false })?.isFile() ?? false; }
  catch { return false; }
};

async function image(root: string, file: string, cv: Canvas, written: string[]) {
  if (!writeReviewFile(root, file, await cv.encode("jpeg", 80))) return null;
  written.push(file);
  return file;
}

interface VisualMemo {
  findings: Finding[];
  checked: [string, string[] | null][];
}

export async function reviewFrames(r: Renderer, findings: Finding[], enabled: boolean, black: Promise<Finding[]>, key?: string, signal?: AbortSignal) {
  const rtime = (t: number) => Math.max(0, Math.min(t, r.duration - 1 / r.fps));
  const requested = new Map<number, Set<string>>();
  const layers = r.layers.filter((L) => TEXTY.has(L.type));
  const layerById = new Map(layers.map((L) => [L.c.id, L]));
  const captionPages = new Map<string, { a: number; b: number; words: string[]; key: string }[]>();
  const visibleCaptionWords = new Map<string, Set<string>>();
  for (const L of layers) if (enabled && L.type === "captions") {
    const cin = Number(L.c._caption_in) || 0;
    const texts = L.pages.map((page) => JSON.stringify(page.map((j) => L.words[j].text)));
    const counts = new Map<string, number>(), positions = new Map<string, number>();
    for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
    const pages = L.spans.flatMap(([start, end], i) => {
      const text = texts[i], position = positions.get(text) ?? 0;
      positions.set(text, position + 1);
      const a = Math.max(0, start), b = Math.min(L.dur, end);
      if (b - a <= 1e-9) return [];
      const words = L.pages[i].map((j) => L.words[j]).filter((w) => w.end > 0 && w.start < L.dur)
        .map((w) => JSON.stringify([round6(cin + w.start), round6(cin + w.end), w.text]));
      return [{ a, b, words, key: JSON.stringify([text, position, counts.get(text)]) }];
    });
    captionPages.set(L.c.id, pages);
    visibleCaptionWords.set(L.c.id, new Set(pages.flatMap((p) => [p.key, ...p.words])));
  }
  const samples = (L: Layer) => (L.type === "text" ? [0.2, 0.5, 0.8].map((p) => L.dur * p) :
    (captionPages.get(L.c.id) ?? []).map(({ a, b }) => (a + b) * 0.5));
  const candidates = enabled ? layers.flatMap((L) => samples(L).map((t) => [rtime(L.start + t), L.c.id] as const)).sort((a, b) => a[0] - b[0]) : [];
  for (let i = 0, n = Math.min(candidates.length, LIMIT); i < n; i++) {
    const [t, id] = candidates[Math.floor(i * candidates.length / n)], q = rtime(Math.round(t * r.fps) / r.fps);
    if (!requested.has(q)) requested.set(q, new Set());
    requested.get(q)!.add(id);
  }
  const memokey = key && requested.size ? reviewDigest([key, "contrast-v8"]) : undefined;
  const file = join(r.root, ".agentcut", "cache", "review-frames.json");
  const imageDir = join(r.root, "previews", "review"), written: string[] = [];
  const saved = memokey ? readReviewFile<{ key: string; memo: VisualMemo }>(r.root, file) : undefined;
  let memo = saved?.key === memokey ? saved?.memo : undefined;
  let canWrite = true;
  const browse = (p: unknown): p is string => typeof p === "string" && dirname(p) === imageDir && isFile(p);
  try { checkDir(r.root, imageDir); }
  catch (e) { if (!(e instanceof EditError && e.code === "unsafe_path")) throw e; memo = undefined; canWrite = false; }
  const valid = Array.isArray(memo?.findings) && Array.isArray(memo?.checked) && memo.findings.every((f) => browse(f?.evidence?.path));
  const scope = key ?? randomUUID();
  const frames = new Map<number, string | null>();
  const pathAt = (t: number, ...coords: unknown[]) => join(imageDir, reviewDigest([scope, t, ...coords]) + ".jpg");
  const missing = (issues: Finding[]) => [...new Set(issues.map((f) => rtime(f.t)))].filter((t) => {
    if (frames.has(t)) return false;
    const path = pathAt(t, "frame");
    if (canWrite && !isFile(path)) return true;
    frames.set(t, canWrite ? path : null);
    return false;
  });
  const evidenceTimes = new Set(missing(findings));
  const times = [...new Set([...(valid ? [] : requested.keys()), ...evidenceTimes])].sort((a, b) => a - b);
  const best = new Map<string, { ratio: number; finding: Finding; image?: Canvas }>(), checked = new Map<VisualMemo["checked"][number][0], VisualMemo["checked"][number][1]>();
  if (times.length <= 128) for (const L of r.layers) L.reviewSamples(times);
  for (const t of times) {
    signal?.throwIfAborted();
    const ids = valid ? undefined : requested.get(t), selected = new Map<string, { read: () => number | undefined; crop: Rect }>();
    const frame = await r.frame(t, false, ids && { ids, text: inspectText(r.canvas, selected) });
    for (const [id, { read, crop }] of selected) {
      const ratio = read();
      if (ratio === undefined) continue;
      const L = layerById.get(id)!;
      const local = t - L.start;
      const page = captionPages.get(id)?.find(({ a, b }) => a <= local && local < b);
      if (L.type !== "captions") checked.set(id, null);
      else if (page) {
        const words = checked.get(id) ?? [];
        words.push(page.key, ...page.words);
        checked.set(id, words);
      }
      const findingKey = page ? JSON.stringify([id, page.a, page.b]) : id;
      if (ratio >= 4.5 || (best.get(findingKey)?.ratio ?? Infinity) <= ratio) continue;
      const file = pathAt(t, id, crop);
      const saved = canWrite && isFile(file);
      let cv: Canvas | undefined;
      if (canWrite && !saved) {
        cv = createCanvas(crop[2], crop[3]);
        cv.getContext("2d").drawImage(frame, ...crop, 0, 0, crop[2], crop[3]);
      }
      best.set(findingKey, { ratio, image: cv, finding: { type: "low_text_contrast", id, t: rounded(t), ratio: +ratio.toFixed(2),
        ...(page && { caption_page_key: page.key, caption_page_words: page.words }),
        message: `${id} has low text contrast (~${ratio.toFixed(1)}:1) against the picture`,
        hint: "try a dark background box, contrasting stroke or shadow, then review again",
        evidence: { clip_id: id, t: rounded(t), path: canWrite ? file : null, kind: "crop" } } });
    }
    if (evidenceTimes.has(t)) frames.set(t, await image(r.root, pathAt(t, "frame"), frame, written));
  }
  if (!valid) {
    const flagged = [...best.values()];
    for (let i = 0; i < flagged.length; i += 4) await Promise.all(flagged.slice(i, i + 4).map(async (f) => {
      if (f.image) f.finding.evidence!.path = await image(r.root, f.finding.evidence!.path!, f.image, written);
    }));
    memo = { findings: flagged.map((f) => f.finding), checked: [...checked] };
    if (memokey && key === reviewFrameKey(r)) writeReviewFile(r.root, file, JSON.stringify({ key: memokey, memo }));
  }
  const blackFindings = await black;
  for (const t of missing(blackFindings).sort((a, b) => a - b)) {
    signal?.throwIfAborted();
    frames.set(t, await image(r.root, pathAt(t, "frame"), await r.frame(t), written));
  }
  findings.push(...blackFindings);
  for (const f of findings) {
    const at = rtime(f.t);
    const id = f.id ?? r.live(at).at(-1)?.c.id ?? r.tl.tracks.flatMap((tr) => tr.clips).find((c) =>
      c.enabled !== false && Number(c.start) <= at && at < Number(c.start) + Number(c.duration))?.id ?? null;
    f.evidence = { clip_id: id, t: rounded(at), path: frames.get(at) ?? null, kind: "preview" };
  }
  findings.push(...memo!.findings);
  return { written, checked: new Map(memo!.checked.map(([id, words]) => [id, words && new Set(words)])), visibleCaptionWords,
    clips: memo!.checked.map(([id]) => id), candidates: enabled ? layers.length : 0,
    samples: [...requested.values()].reduce((n, ids) => n + ids.size, 0) };
}
