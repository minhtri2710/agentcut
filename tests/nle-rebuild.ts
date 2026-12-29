// What an editor would show and play from a hand-off file, rebuilt from the file alone: its clips, offsets, ranges, lanes, transitions, volumes and the media it
// links to (relative links against the file's folder). Pictures: cover / contain conform, straight alpha over, a linear cross dissolve. Sound: gain, linear
// fades, an equal-power crossfade. Native titles are not drawn (they are the editor's).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Item {
  name: string;
  /** stacking: higher is on top */
  layer: number;
  /** timeline frames */
  at: number; dur: number;
  /** source position of the item's first frame, in timeline frames before the speed */
  from: number; speed: number;
  path: string; still: boolean; picture: boolean; sound: boolean; contain: boolean; opacity: number; gain: number; fadeIn: number; fadeOut: number;
  /** cross dissolve into / out of this item: frames before `at` / after `at + dur` it also plays */
  head: number; tail: number;
  transIn?: { at: number; dur: number }; transOut?: { at: number; dur: number };
}
export interface Rebuilt { items: Item[]; titles: string[]; fps: number; frames: number; links: string[] }

const pathOf = (src: string, base: string) => (src.startsWith("file:") ? fileURLToPath(src) : join(base, ...src.split("/").map(decodeURIComponent)));
const seconds = (v: string | undefined) => {
  if (!v) return 0;
  const [n, d] = v.replace(/s$/, "").split("/");
  return Number(n) / Number(d ?? 1);
};

interface Node { tag: string; attrs: Record<string, string>; kids: Node[] }
function parseXml(xml: string): Node {
  const root: Node = { tag: "", attrs: {}, kids: [] }, stack = [root];
  for (const [, close, tag, rest, self] of xml.matchAll(/<(\/?)([\w-]+)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g)) {
    if (close) { stack.pop(); continue; }
    const node: Node = { tag, attrs: Object.fromEntries([...rest.matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")])), kids: [] };
    stack.at(-1)!.kids.push(node);
    if (!self) stack.push(node);
  }
  return root;
}
const all = (n: Node, tag: string): Node[] => [...(n.tag === tag ? [n] : []), ...n.kids.flatMap((k) => all(k, tag))];

export function readFcpxml(file: string): Rebuilt {
  const doc = parseXml(readFileSync(file, "utf8")), base = dirname(file);
  const seq = all(doc, "sequence")[0];
  const rate = all(doc, "format").find((f) => f.attrs.id === seq.attrs.format)!;
  const fps = 1 / seconds(rate.attrs.frameDuration), F = (v?: string) => Math.round(seconds(v) * fps);
  const assets = new Map(all(doc, "asset").map((a) => [a.attrs.id, { path: pathOf(a.kids.find((k) => k.tag === "media-rep")!.attrs.src, base), ...a.attrs }]));
  const items: Item[] = [], titles: string[] = [], links = all(doc, "media-rep").map((m) => m.attrs.src);
  const read = (n: Node, at: number, layer: number): Item | null => {
    const video = n.tag === "clip" ? n.kids.find((k) => k.tag === "video") : undefined;
    if (n.tag === "title") { titles.push(n.attrs.name); return null; }
    if (n.tag !== "asset-clip" && !video) return null;
    const a = assets.get((video ?? n).attrs.ref)! as any;
    const points = n.kids.find((k) => k.tag === "timeMap")?.kids;
    const speed = points ? seconds(points[1].attrs.value) / seconds(points[1].attrs.time) : 1;
    const volume = n.kids.find((k) => k.tag === "adjust-volume");
    const fade = (tag: string) => F(volume && all(volume, tag)[0]?.attrs.duration);
    const on = n.attrs.enabled !== "0";
    const item: Item = {
      name: n.attrs.name, layer, at, dur: F(n.attrs.duration), from: video ? 0 : F(n.attrs.start), speed, path: a.path, still: !!video,
      picture: on && a.hasVideo === "1" && n.attrs.srcEnable !== "audio", sound: on && !video && a.hasAudio === "1" && n.attrs.srcEnable !== "video",
      contain: n.kids.find((k) => k.tag === "adjust-conform")?.attrs.type === "fit", opacity: Number(n.kids.find((k) => k.tag === "adjust-blend")?.attrs.amount ?? 1),
      gain: volume?.attrs.amount ? 10 ** (Number(volume.attrs.amount.replace("dB", "")) / 20) : 1, fadeIn: fade("fadeIn"), fadeOut: fade("fadeOut"), head: 0, tail: 0,
    };
    items.push(item);
    return item;
  };
  let pending: { at: number; dur: number } | undefined, previous: Item | null = null;
  for (const n of all(doc, "spine")[0].kids) {
    if (n.tag === "transition") { pending = { at: F(n.attrs.offset), dur: F(n.attrs.duration) }; continue; }
    const at = F(n.attrs.offset), local = F(n.attrs.start);
    const item = read(n, at, 0);
    if (pending) {
      if (previous) { previous.tail = pending.at + pending.dur - (previous.at + previous.dur); previous.transOut = pending; }
      if (item) { item.head = item.at - pending.at; item.transIn = pending; }
      pending = undefined;
    }
    previous = item;
    for (const k of n.kids) if (k.attrs.lane) read(k, at + F(k.attrs.offset) - local, Number(k.attrs.lane));
  }
  return { items, titles, fps, frames: F(seq.attrs.duration), links };
}

export function readOtio(file: string): Rebuilt {
  const doc = JSON.parse(readFileSync(file, "utf8")), base = dirname(file);
  const items: Item[] = [], titles: string[] = [], links: string[] = [];
  let fps = 0, frames = 0;
  doc.tracks.children.forEach((track: any, layer: number) => {
    let at = 0, pending: any, previous: Item | null = null;
    for (const c of track.children) {
      if (c.OTIO_SCHEMA === "Transition.1") { pending = { at: at - c.in_offset.value, dur: c.in_offset.value + c.out_offset.value, inOffset: c.in_offset.value }; continue; }
      const dur = c.source_range.duration.value;
      fps = c.source_range.duration.rate;
      let item: Item | null = null;
      if (c.OTIO_SCHEMA === "Clip.2") {
        const ref = c.media_references.DEFAULT_MEDIA, meta = ref.metadata.agentcut, on = c.enabled && track.enabled;
        links.push(ref.target_url);
        item = {
          name: c.name, layer, at, dur, from: c.source_range.start_time.value, speed: c.effects[0]?.time_scalar ?? 1, path: pathOf(ref.target_url, base), still: meta.kind === "image",
          picture: on && track.kind === "Video" && meta.kind !== "audio", sound: on && track.kind === "Audio", contain: false, opacity: 1, gain: 1, fadeIn: 0, fadeOut: 0, head: 0, tail: 0,
        };
        // an OTIO source position is in source frames at the timeline rate; a retimed clip's is read at its speed (export.ts writes in + head x speed)
        item.from = item.from / item.speed;
        items.push(item);
      } else if (c.name?.startsWith("Title:")) titles.push(c.name);
      if (pending) {
        if (previous) { previous.tail = pending.at + pending.dur - (previous.at + previous.dur); previous.transOut = pending; }
        if (item) { item.head = item.at - pending.at; item.transIn = pending; }
        pending = undefined;
      }
      previous = item;
      at += dur;
    }
    frames = Math.max(frames, at);
  });
  return { items, titles, fps, frames, links };
}

const raw = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", ...args], { maxBuffer: 1 << 29 });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const decoded = new Map<string, Buffer>();
/** frame `n` of the source at `rate` frames a second, as RGBA on a W x H canvas */
function sourceFrame(it: Item, n: number, fps: number, W: number, H: number) {
  const second = it.still ? 0 : ((it.from + n - it.at) * it.speed) / fps;
  const key = [it.path, second.toFixed(5), it.contain, W, H].join("|");
  let got = decoded.get(key);
  if (!got) {
    const conform = it.contain ? `scale=${W}:${H}:force_original_aspect_ratio=decrease,format=rgba,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0`
      : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
    // the frame shown at `second`: the last one that starts at or before it
    const seek = it.still ? "" : `trim=start=${Math.max(0, second - 0.5).toFixed(5)},select=lte(t\\,${(second + 0.002).toFixed(5)}),`;
    const out = raw(["-i", it.path, "-vf", `${seek}${conform},format=rgba`, ...(it.still ? ["-frames:v", "1"] : ["-fps_mode", "passthrough"]), "-f", "rawvideo", "-"]);
    if (out.length < W * H * 4) throw new Error(`${it.path} has no frame at ${second}`);
    decoded.set(key, (got = Buffer.from(out.subarray(out.length - W * H * 4))));
  }
  return got;
}

/** The picture of timeline frame `n` over black, RGBA. */
export function picture(r: Rebuilt, n: number, W: number, H: number) {
  const out = Buffer.alloc(W * H * 4);
  for (let i = 3; i < out.length; i += 4) out[i] = 255;
  const showing = r.items.filter((it) => it.picture && n >= it.at - it.head && n < it.at + it.dur + it.tail);
  for (const it of showing.sort((a, b) => a.layer - b.layer || a.at - b.at)) {
    const src = sourceFrame(it, n, r.fps, W, H);
    const fade = it.transIn && n < it.transIn.at + it.transIn.dur ? Math.max(0, (n - it.transIn.at) / it.transIn.dur) : 1;
    for (let i = 0; i < out.length; i += 4) {
      const a = (src[i + 3] / 255) * it.opacity * fade;
      if (a <= 0) continue;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(src[i + c] * a + out[i + c] * (1 - a));
    }
  }
  return out;
}

export const RATE = 48000;
const heard = new Map<string, Float32Array>();
/** the file's sound; `cut` retimes [from, from + seconds) of it by speed with the pitch kept, as an editor's retime does */
export function samples(path: string, cut?: { from: number; seconds: number; speed: number }) {
  const key = [path, cut?.from, cut?.seconds, cut?.speed].join("|");
  let got = heard.get(key);
  if (!got) {
    const tempo: string[] = [];
    for (let s = cut?.speed ?? 1; s !== 1; ) { const step = Math.min(2, Math.max(0.5, s)); tempo.push(`atempo=${step}`); s /= step; if (Math.abs(s - 1) < 1e-9) break; }
    const filters = cut ? ["-af", [`atrim=start=${cut.from}:duration=${cut.seconds}`, "asetpts=PTS-STARTPTS", ...tempo].join(",")] : [];
    const b = raw(["-i", path, "-vn", ...filters, "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-"]);
    heard.set(key, (got = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))));
  }
  return got;
}

/** The mix of the whole file, interleaved stereo. */
export function sound(r: Rebuilt) {
  const at = (frame: number) => Math.round((frame / r.fps) * RATE);
  const out = new Float32Array(at(r.frames) * 2);
  for (const it of r.items) {
    if (!it.sound) continue;
    const retimed = it.speed !== 1;
    const src = retimed ? samples(it.path, { from: (it.from * it.speed) / r.fps, seconds: (it.dur * it.speed) / r.fps, speed: it.speed }) : samples(it.path);
    const from = retimed ? 0 : at(it.from), start = at(it.at - it.head), end = Math.min(at(it.at + it.dur + it.tail), out.length / 2), zero = at(it.at);
    for (let s = Math.max(0, start); s < end; s++) {
      const k = from + (s - zero);
      if (k < 0 || k * 2 + 1 >= src.length) continue;
      let g = it.gain;
      if (it.fadeIn) g *= Math.min(1, Math.max(0, (s - zero) / at(it.fadeIn)));
      if (it.fadeOut) g *= Math.min(1, Math.max(0, (at(it.at + it.dur) - s) / at(it.fadeOut)));
      if (it.transIn && s < at(it.transIn.at + it.transIn.dur)) g *= Math.sin((Math.PI / 2) * Math.max(0, (s - at(it.transIn.at)) / at(it.transIn.dur)));
      if (it.transOut && s >= at(it.transOut.at)) g *= Math.cos((Math.PI / 2) * Math.min(1, (s - at(it.transOut.at)) / at(it.transOut.dur)));
      out[s * 2] += src[k * 2] * g;
      out[s * 2 + 1] += src[k * 2 + 1] * g;
    }
  }
  return out;
}
