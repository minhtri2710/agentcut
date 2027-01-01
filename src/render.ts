// Skia compositor. Sources are decoded+fitted by FFmpeg (or drawn natively), composited with full keyframe
// control on a 2D canvas, and streamed to an FFmpeg encoder with back-pressure.
import * as Skia from "@napi-rs/canvas";
import { type Canvas, createCanvas, ImageData, LottieAnimation, type SKRSContext2D } from "@napi-rs/canvas";
import { setCanvas } from "./canvas.ts";
import * as A from "./anim.ts";
import { type Easing, ease } from "./ease.ts";
import { applyEffects, applyMask, glitchRng, scratch, shapePath } from "./effects.ts";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { coverOffset, FrameSource, hwDecodes, HWACCEL, MATTE_FACTS, videoToolbox } from "./media.ts";
import { transitionSpan } from "./pair.ts";
import { run, turn } from "./proc.ts";
import { edgesOf, ringPx, safeCentredWidth, safeZones, SHADOW } from "./safe-area.ts";
import {
  type Blend, type Clip, css, type Dict, type Mask, type Shape, EditError, isOn, isOpaqueClip, parseColor, parseLen, parseTime, resolve, sourceLen, type Timeline, totalDuration,
  type Track, type Transition, transitionOf, type VideoFacts, visualPlan,
} from "./model.ts";
import { captionPages, captionWords, type CWord, PAGE_POP, pageSpans, splitWords, WORD_POP } from "./captions.ts";
import { revealIssues, ZOOM_MAX } from "./schema.ts";
import { sheetCoverage, sheetFrameIndex } from "./sheet.ts";
import { maxWidthPx, renderText, revealCount, TextStyle, widestWord } from "./text.ts";
import * as MB from "./motion-blur.ts";
import * as Pin from "./pin.ts";

setCanvas(Skia);

const BLEND: Record<Blend, SKRSContext2D["globalCompositeOperation"]> = {
  normal: "source-over", multiply: "multiply", screen: "screen", add: "lighter", overlay: "overlay", darken: "darken",
  lighten: "lighten", color_dodge: "color-dodge", soft_light: "soft-light", difference: "difference",
};

/** Layers the sheet probe paints as opaque stand-ins instead of decoding them. */
const STAND_IN: ReadonlySet<string> = new Set(["video", "image", "lottie", "compound"]);

const even = (v: number) => Math.max(2, 2 * Math.round(v / 2));

interface Frame { canvas?: Canvas; buf?: Buffer; w: number; h: number; under?: { img: Canvas; w: number; h: number }; static?: boolean }

const toCanvas = (buf: Buffer, w: number, h: number) => {
  const cv = createCanvas(w, h);
  cv.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, w * h * 4), w, h), 0, 0);
  return cv;
};

class LRU<V> extends Map<string, V> {
  constructor(private n = 24) { super(); }
  getOr(k: string, f: () => V): V {
    const v = super.get(k);
    if (v !== undefined) { super.delete(k); super.set(k, v); return v; }
    const nv = f(); super.set(k, nv);
    if (this.size > this.n) super.delete(this.keys().next().value!);
    return nv;
  }
}

// ------------------------------------------------------------------ per-clip layer
export class Layer {
  type: string; start: number; dur: number; end: number;
  /** prev: the layer its transition plays from; next: the layers whose transitions play from it (on a free track, more than one can) */
  prev: Layer | null = null; next: Layer[] = [];
  q = 1; opaque = false; box: [number, number] = [0, 0];
  /** motion blur is on for this clip: its own setting, else the video's (in a compound, the compound clip's) */
  blurs: boolean; jumps: ReturnType<typeof MB.jumps> = [];
  /** corner pin: the four points (canvas px) over clip time, and the flat box laid onto them (canvas px; media clips) */
  pin?: Pin.CornerKey[]; flat?: [number, number]; flatCanvas?: Canvas;
  /** the last warp of a pinned clip: what it was made from and where it lies (a still on a still shape is warped once) */
  warped?: { canvas: Canvas; of: Canvas | Buffer; key: string };
  /** the pixels of a pinned clip's flat picture, read once off a canvas whose content is fixed */
  pictured?: { of: Canvas; picture: Pin.Picture };
  asset?: Dict; src?: FrameSource; cache = new LRU<Canvas>(32);
  words: CWord[] = []; pages: number[][] = []; spans: [number, number][] = [];
  private lottie?: LottieAnimation; private canvasBuf?: Canvas; private tinyBuf?: Canvas; private style?: TextStyle; private wrap?: [number, number]; private floors = new Map<number, number>();
  private pan = false; private panBuf?: Buffer;
  /** keyframes.zoom as the part of the view it shows (1 / zoom), which is what moves evenly */
  private part?: [number, number, unknown?][]; private zoomed?: Canvas; private zoomSrc?: Canvas;
  private ramp?: any[]; private sampler?: (t: number) => number; private staticFr?: Frame; private child?: Renderer;
  constructor(public r: Renderer, public track: Track, public c: Clip, start: number, duration: number) {
    this.type = c.type; this.start = start; this.dur = duration; this.end = this.start + this.dur;
    this.blurs = (c.motion_blur ?? r.tl.settings.motion_blur) === true;
    const k = r.k;
    if (this.type === "video" || this.type === "image" || this.type === "lottie") {
      this.asset = r.tl.assets[c.asset];
      const size = c.size;
      this.box = [size ? parseLen(size[0], r.W0) * k : r.W, size ? parseLen(size[1], r.H0) * k : r.H];
      const sk = c.keyframes?.scale;
      let mx = Number(c.scale ?? 1) * (sk ? Math.max(...sk.map((x: any) => A.parseKfs([x])[0][1])) : 1);
      if (c.motion) mx *= 1.15;
      this.q = Math.min(1.5, Math.max(1, mx > 1.06 ? mx : 1)); // oversample only for real zoom-ins
      const zk = c.keyframes?.zoom;
      if (zk) {
        const pts = A.parseKfs(zk);
        this.part = pts.map(([t, v, e]) => [t, 1 / Math.min(ZOOM_MAX, Math.max(1, v)), e]);
        // decode as many source pixels as the closest zoom can use, at most twice the box: a zoom into a 4K recording stays sharp
        const crop = c.crop ?? {}, cw = this.asset!.width! * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), ch = this.asset!.height! * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0));
        const spare = 1 / Math.max(this.box[0] / cw, this.box[1] / ch);
        this.q = Math.max(this.q, Math.min(2, spare, Math.max(...pts.map(([, v]) => v))));
      }
      const fit = c.fit ?? "cover";
      this.opaque = isOpaqueClip(r.tl, c);
      if (c.keyframes?.speed) this.ramp = c.keyframes.speed;
      this.pan = fit === "cover" && this.type !== "lottie" && !!(c.keyframes?.focus_x || c.keyframes?.focus_y || zk);
    }
    if (Pin.isPinned(c) && Pin.PINNABLE.has(this.type)) this.pinUp(k);
    if (this.type === "captions") {
      this.words = captionWords(c);
      this.pages = captionPages(this.words, c.max_words);
      this.spans = pageSpans(this.words, this.pages);
    }
    if (this.type === "compound") this.box = [r.W, r.H];
    if (this.type === "color") this.opaque = isOpaqueClip(r.tl, c);
  }

  /** Read the corners, and set `q`, the pixels of the flat picture per canvas px of its box. A media clip's box is its `size`, else the whole source after
   *  crop, so all of it goes to the corners; it is kept as fine as the source, so the warp is the one resampling it gets (shrinking it first would filter
   *  twice, and shimmer). A text or shape is drawn with about as many pixels as the longest side of its shape shows. */
  private pinUp(k: number) {
    const c = this.c, r = this.r, list = c.keyframes?.corners ?? [[0, c.corners]];
    const keys = Pin.cornerKeys(list, r.W0, r.H0);
    if (typeof keys === "string") throw new EditError(`clip '${c.id}': ${keys}`, "bad_value");
    this.pin = keys.map(([t, q, e]) => [t, q.map(([x, y]) => [x * k, y * k]) as Pin.Quad, e]);
    this.opaque = false;
    const side = (i: number, j: number) => Math.max(...this.pin!.map(([, q]) => Math.hypot(q[j][0] - q[i][0], q[j][1] - q[i][1])));
    const fill = (w: number, h: number) => Math.max(Math.max(side(0, 1), side(3, 2)) / w, Math.max(side(0, 3), side(1, 2)) / h);
    if (this.type === "text") return; // set when its words are first measured (textStyle)
    if (this.type === "shape") {
      const { width, height } = this.shapeSize();
      this.q = Math.min(fill(width, height), PIN_PIXELS / Math.max(width, height));
      return;
    }
    const a = this.asset!, crop = c.crop ?? {};
    const own = [a.width! * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), a.height! * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0))];
    const [w, h] = c.size ? this.box : [own[0] * k, own[1] * k];
    this.box = [w, h];
    this.q = Math.min(Math.max(1, own[0] / w, own[1] / h), PIN_PIXELS / Math.max(w, h));
    this.flat = [Math.max(2, Math.round(w * this.q)), Math.max(2, Math.round(h * this.q))];
  }

  /** the shape a pinned clip has at clip-local time tl, canvas px, as placed (before animation) */
  pinnedAt(tl: number): Pin.Quad { return Pin.quadAt(this.pin!, tl); }

  /** canvas px per project px of a drawn text or shape: the renderer's, and for a pinned one as much finer as its shape shows it */
  private get k() { return this.r.k * (this.type === "text" || this.type === "shape" ? this.q : 1); }

  /** the source second a video's picture comes from at clip-local time tl, as media() reads it: in + the offset; reversed, read back from the segment's end;
   *  frozen, the in-point; looped, wrapped into the source's length */
  sourceAt(tl: number) {
    const c = this.c, cin = parseTime(c.in ?? 0);
    if (c.freeze) return cin;
    // reversed: read back from the segment's end by what the clip has used (a ramp's integral), held at the in-point once the segment is used up (audio.ts likewise)
    const speed = Number(c.speed ?? 1) || 1, used = this.ramp ? this.ramped(tl) : tl * speed, u = c.reverse ? Math.max(0, this.dur * speed - used) : used;
    const D = this.asset ? sourceLen(this.asset as never, c.type) : 0, s = cin + u;
    return isOn(c, "loop") && D > 0 && s >= D ? s % D : s;
  }

  /** source seconds a speed ramp has used by clip-local time tl */
  private ramped(tl: number) { return (this.sampler ??= A.speedSampler(this.ramp!))(tl); }

  /** source seconds since the in-point at clip-local time tl */
  private srcOffset(tl: number) { return this.ramp ? this.ramped(tl) : tl * Number(this.c.speed ?? 1); }

  media(): FrameSource {
    if (!this.src) {
      if (this.r.closed) throw new Error("renderer closed: no decoder starts after close()");
      const c = this.c, a = this.asset!, r = this.r;
      const speed = Number(c.speed ?? 1) || 1;
      const fit = c.fit === "blur" ? "contain" : c.fit ?? "cover";
      const mt = c._matte; // remove_background: the cached alpha matte replaces the source pixels (ops-vision attachPrepared)
      const sm = c._smooth; // smooth_slow_motion: the made file replaces the source over the stretch the clip reads, on the same clock less `from`
      const srcFps = sm ? sm.fps : a.fps;
      this.src = new FrameSource({
        path: mt ? mt.path : sm ? sm.path : a.path, kind: a.kind, srcW: mt ? mt.w : a.width!, srcH: mt ? mt.h : a.height!, srcFps,
        srcIn: parseTime(c.in ?? 0) - (sm ? sm.from : 0), segLen: this.dur * speed,
        rate: this.ramp ? (srcFps || r.fps) : r.fps / speed,
        fit, box: [this.box[0] * this.q, this.box[1] * this.q], focus: c.focus, crop: c.crop, filters: c.filters, color: c.color, pan: this.pan, interactive: r.interactive, retain: r.retain,
        loop: isOn(c, "loop"), srcDuration: sm ? sm.seconds : sourceLen(a, c.type), reverse: !!c.reverse, freeze: !!c.freeze,
        ...(mt ? { facts: MATTE_FACTS } : sm ? { codec: "h264", facts: sm.facts, hold: true } : { codec: a.codec, alpha: a.alpha, facts: a as VideoFacts, streamGroup: a.stream_group }),
      });
    }
    return this.src;
  }

  /** compound: lazily built child compositor over the nested tracks (transparent, no global effects, same scale) */
  private sub(): Renderer {
    if (!this.child) {
      if (this.r.closed) throw new Error("renderer closed: no nested renderer starts after close()");
      const r = this.r, { effects, ...st } = r.tl.settings;
      const ch = new Renderer({ version: r.tl.version, revision: r.tl.revision, name: this.c.id, settings: { ...st, background: "#00000000", duration: null, motion_blur: this.c.motion_blur ?? st.motion_blur },
        assets: r.tl.assets, tracks: this.c.tracks ?? [], markers: [] }, r.k, r.skipText, r.interactive, r.retain);
      // the nested timeline runs at the compound's speed, so the shutter covers that much more of it, and only the part the compound plays
      ch.shutter = r.shutter * (Number(this.c.speed ?? 1) || 1);
      ch.plays = [this.subT(0), this.subT(this.dur)];
      this.child = ch;
    }
    return this.child;
  }
  /** nested-timeline time at clip-local time tl */
  private subT(tl: number) { return parseTime(this.c.in ?? 0) + tl * (Number(this.c.speed ?? 1) || 1); }

  /** Start decoding the frame for clip-local time tl (lets several layers decode concurrently). */
  async warm(tl: number, signal?: AbortSignal): Promise<void> {
    if (this.type === "compound") { const t = this.subT(tl), ch = this.sub(); return ch.warm(t, ch.live(t), signal); }
    if (this.type !== "video" && this.type !== "image") return;
    if ((this.type === "image" || this.c.freeze) && !this.pan) { if (!this.staticFr) await this.frame(tl, new A.Mods(), signal); return; }
    await this.media().readAt(this.srcOffset(tl), signal);
  }

  /** Project px a text box adds around its wrapped text (outline, padding, shadow or glow, pill) as review measures it, at reviewScale. */
  ring(highlightBg?: string): number { return ringPx(this.c, this.r.W0, this.r.H0, highlightBg); }

  /** Wrap width in canvas px for `text` (the clip's text, or caption page `key`). The default and the safe width are worked out once in project px so every
   *  render scale wraps the same words: with no max_width, a horizontally centred box stays inside the title area and, unless anchored to the top or bottom
   *  or given a y, clear of the side UI zones. Never narrower than the widest word of `text` that layout would keep whole, in canvas px as layout measures it. */
  private wrapWidth(text: string, key: number, d?: string, highlightBg?: string): number {
    if (!this.wrap) {
      const c = this.c, { W0, H0 } = this.r, edges = edgesOf(c.position), def = maxWidthPx(c, W0, 1, d);
      let safe = def;
      if (!this.pin && c.max_width === undefined && c.x === undefined && !edges.some((e) => e === "left" || e === "right"))
        safe = safeCentredWidth(W0, H0, this.ring(highlightBg), c.y === undefined && !edges.some((e) => e === "top" || e === "bottom"));
      this.wrap = [def, safe];
    }
    const [def, safe] = this.wrap, k = this.k;
    if (safe >= def) return def * k;
    let floor = this.floors.get(key);
    if (floor === undefined) this.floors.set(key, (floor = widestWord(text, this.textStyle())));
    return Math.min(def * k, Math.max(safe * k, floor));
  }

  textStyle(): TextStyle {
    if (!this.style) {
      this.style = new TextStyle(this.c, this.k, Math.min(this.r.W0, this.r.H0));
      if (this.pin) { // measured at the video's own scale, then drawn as large as the shape shows it
        const text = String(this.c.text ?? ""), flat = renderText(text, this.style, this.wrapWidth(text, 0));
        const side = (i: number, j: number) => Math.max(...this.pin!.map(([, q]) => Math.hypot(q[j][0] - q[i][0], q[j][1] - q[i][1])));
        this.q = Math.min(Math.max(side(0, 1) / flat.width, side(0, 3) / flat.height), PIN_PIXELS / Math.max(flat.width, flat.height));
        this.style = new TextStyle(this.c, this.k, Math.min(this.r.W0, this.r.H0));
      }
    }
    return this.style;
  }

  /** Geometry for region and sheet queries. Read fitted media dimensions, never decode a candidate frame. */
  boundsFrame(tl: number, m: A.Mods): Frame | null {
    const c = this.c;
    switch (this.type) {
      case "video": case "image": {
        if (c.fit === "blur") return this.scaledBox();
        const [w, h] = this.media().view;
        return { w, h };
      }
      case "lottie": return this.scaledBox();
      case "compound": {
        const ch = this.sub();
        return ch.live(this.subT(tl)).length ? { w: ch.W, h: ch.H } : null;
      }
      case "color": return this.colorSize();
      case "shape": {
        const { width, height } = this.shapeSize();
        return { w: width, h: height };
      }
      case "text": case "captions": return this.artwork(tl, m);
    }
    return null;
  }

  private artwork(tl: number, m: A.Mods): Frame | null {
    const c = this.c;
    switch (this.type) {
      case "shape": { const cv = this.cache.getOr("shape", () => this.drawShape()); return { canvas: cv, w: cv.width, h: cv.height }; }
      case "color": { const cv = this.cache.getOr("color", () => this.drawColor()); return { canvas: cv, w: cv.width, h: cv.height }; }
      case "text": {
        const st = this.textStyle();
        const text = String(c.text ?? "");
        const mw = this.wrapWidth(text, 0);
        const n = [...(st.uppercase ? text.toUpperCase() : text)].length;
        if (c.reveal) return this.revealFrame(tl, text, st);
        const vc = m.chars === null ? null : Math.floor(m.chars * n + 1e-6);
        const nw = splitWords(text).length;
        const vw = m.words === null ? null : Math.ceil(m.words * nw - 1e-6);
        const cv = this.cache.getOr(`t${vc}|${vw}`, () => renderText(text, st, mw, { visibleChars: vc, visibleWords: vw }));
        return { canvas: cv, w: cv.width, h: cv.height };
      }
      case "captions": { const cv = this.captionFrame(tl, m); return cv ? { canvas: cv, w: cv.width, h: cv.height } : null; }
    }
    return null;
  }

  /** No candidate decoding: substitute opaque pixels for fitted media and nested content. */
  probeFrame(tl: number, m: A.Mods): Frame | null {
    if (this.type === "color" || this.type === "shape") return this.artwork(tl, m);
    const fr = this.boundsFrame(tl, m);
    if (!fr || fr.canvas) return fr;
    const canvas = scratch(fr.w, fr.h);
    canvas.getContext("2d").fillRect(0, 0, fr.w, fr.h);
    return { ...fr, canvas };
  }

  private scaledBox() { return { w: Math.round(this.box[0] * this.q), h: Math.round(this.box[1] * this.q) }; }

  /** span: the clip-local shutter a focus pan is blurred over (passed when a blurred clip is drawn; a query leaves it out) */
  async frame(tl: number, m: A.Mods, signal?: AbortSignal, span?: [number, number]): Promise<Frame | null> {
    const c = this.c, r = this.r;
    switch (this.type) {
      case "video": case "image": {
        const s = this.media();
        if (this.pan) return this.panFrame(await s.readAt(this.type === "image" ? 0 : this.srcOffset(tl), signal), s, tl, span);
        if (this.type === "image" || c.freeze) { // still: decode + upload once, then reuse the canvas every frame
          if (!this.staticFr) {
            const buf = await s.readAt(0, signal);
            this.staticFr = c.fit === "blur" ? this.blurFill(buf, s.w, s.h, true) : { canvas: toCanvas(buf, s.w, s.h), w: s.w, h: s.h };
            this.staticFr.static = true;
            s.close();
          }
          return this.staticFr;
        }
        const buf = await s.readAt(this.srcOffset(tl), signal);
        if (c.fit !== "blur") return { buf, w: s.w, h: s.h };
        return this.blurFill(buf, s.w, s.h);
      }
      case "lottie": {
        this.lottie ??= LottieAnimation.loadFromFile(this.asset!.path);
        const an = this.lottie, { w: bw, h: bh } = this.scaledBox();
        const cv = (this.canvasBuf ??= createCanvas(bw, bh));
        const ctx = cv.getContext("2d");
        ctx.clearRect(0, 0, bw, bh);
        let t = parseTime(c.in ?? 0) + tl * Number(c.speed ?? 1);
        if (isOn(c, "loop") && an.duration > 0) t %= an.duration; else t = Math.min(t, an.duration - 1e-3);
        an.seekTime(t);
        const s = Math.min(bw / an.width, bh / an.height);
        an.render(ctx as any, { x: (bw - an.width * s) / 2, y: (bh - an.height * s) / 2, width: an.width * s, height: an.height * s });
        return { canvas: cv, w: bw, h: bh };
      }
      case "text": case "captions": case "shape": case "color": return this.artwork(tl, m);
      case "compound": { // the child's canvas is reused every frame: never static/mutable, so effects copy it
        const ch = this.sub(), t = this.subT(tl);
        if (!ch.live(t).length) return null;
        return { canvas: await ch.frame(t, false, signal), w: ch.W, h: ch.H };
      }
    }
    return null;
  }

  /** animated focus (keyframes.focus_x/focus_y): crop the visible window out of the cover-scaled source frame */
  private panFrame(buf: Buffer, s: FrameSource, tl: number, span?: [number, number]): Frame {
    const kf = this.c.keyframes, [vw, vh] = s.view, f0 = this.c.focus ?? [0.5, 0.5];
    const focus = (at: number): [number, number] => [Math.min(1, Math.max(0, kf.focus_x ? A.kfValue(kf.focus_x, at) : Number(f0[0]))), Math.min(1, Math.max(0, kf.focus_y ? A.kfValue(kf.focus_y, at) : Number(f0[1])))];
    if (this.part && this.zoomAt(tl, span) > 1) return this.zoomFrame(buf, s, focus, tl, span);
    const corner = (at: number): [number, number] => {
      const [fx, fy] = focus(at);
      return [Math.round(coverOffset(fx, s.w, vw)), Math.round(coverOffset(fy, s.h, vh))];
    };
    if (span) {
      const [a, b] = span, [p, q, r] = [a, (a + b) / 2, b].map(corner); // by way of the middle: a pan may turn back
      const n = MB.instants((Math.hypot(q[0] - p[0], q[1] - p[1]) + Math.hypot(r[0] - q[0], r[1] - q[1])) / this.q);
      if (n > 1) return this.pannedOver(buf, s, MB.inOrder(Array.from({ length: n }, (_, i) => corner(a + (b - a) * (i + 0.5) / n)), (at) => at));
    }
    const [x0, y0] = corner(tl);
    const out = (this.panBuf ??= Buffer.alloc(vw * vh * 4)); // consumed before the next frame of this layer
    for (let y = 0; y < vh; y++) buf.copy(out, y * vw * 4, ((y0 + y) * s.w + x0) * 4, ((y0 + y) * s.w + x0 + vw) * 4);
    return { buf: out, w: vw, h: vh };
  }

  /** the largest zoom at clip-local time tl, or within the shutter */
  private zoomAt(tl: number, span?: [number, number]) {
    return Math.max(...(span ? [span[0], (span[0] + span[1]) / 2, span[1], tl] : [tl]).map((t) => 1 / Math.min(1, Math.max(1 / ZOOM_MAX, A.kfValue(this.part!, t)))));
  }

  /** keyframes.zoom: the part of the view around the focus, enlarged to the view; averaged over the shutter when it moves under motion blur */
  private zoomFrame(buf: Buffer, s: FrameSource, focus: (at: number) => [number, number], tl: number, span?: [number, number]): Frame {
    const [vw, vh] = s.view;
    const window = (at: number) => {
      const part = Math.min(1, Math.max(1 / ZOOM_MAX, A.kfValue(this.part!, at))), w = vw * part, h = vh * part, [fx, fy] = focus(at);
      return [coverOffset(fx, s.w, w), coverOffset(fy, s.h, h), w, h];
    };
    let at = [window(tl)];
    if (span) {
      const [a, b] = span, [p, q, r] = [a, (a + b) / 2, b].map(window), grown = (x: number[]) => vw / x[2];
      const travel = (x: number[], y: number[]) => Math.max(Math.hypot(y[0] - x[0], y[1] - x[1]), Math.hypot(y[0] + y[2] - x[0] - x[2], y[1] + y[3] - x[1] - x[3])) * grown(y);
      const n = MB.instants((travel(p, q) + travel(q, r)) / this.q);
      if (n > 1) at = Array.from({ length: n }, (_, i) => window(a + (b - a) * (i + 0.5) / n));
    }
    const photo = (this.zoomSrc ??= createCanvas(s.w, s.h));
    photo.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, s.w * s.h * 4), s.w, s.h), 0, 0);
    const out = (this.zoomed ??= createCanvas(vw, vh)), ctx = out.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, vw, vh);
    at.forEach(([x, y, w, h], i) => { ctx.globalAlpha = 1 / (i + 1); ctx.drawImage(photo, x, y, w, h, 0, 0, vw, vh); }); // a running average
    ctx.globalAlpha = 1;
    return { canvas: out, w: vw, h: vh };
  }

  /** the window averaged over the places it holds during the shutter (a power of two of them), sampled from the source picture around them */
  private pannedOver(buf: Buffer, s: FrameSource, at: [number, number][]): Frame {
    const [vw, vh] = s.view, [fx, fy] = at[0];
    const xs = at.map((p) => p[0]), ys = at.map((p) => p[1]), x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0 + vw, h = Math.max(...ys) - y0 + vh;
    const part = createCanvas(w, h);
    part.getContext("2d").drawImage(toCanvas(buf, s.w, s.h), x0, y0, w, h, 0, 0, w, h);
    const steps = MB.passes(at.map(([x, y]) => [1, 0, 0, 1, fx - x, fy - y]));
    const all = MB.average(part, createCanvas(w, h), w, h, 0, 0, steps);
    const out = createCanvas(vw, vh);
    out.getContext("2d").drawImage(all, fx - x0, fy - y0, vw, vh, 0, 0, vw, vh);
    return { canvas: out, w: vw, h: vh };
  }

  /** fit "blur": the contained frame + a tiny blurred cover copy that draw() stretches underneath (no full-res temp). */
  private blurFill(buf: Buffer, w: number, h: number, fresh = false): Frame {
    const { w: bw, h: bh } = this.scaledBox();
    const fg = fresh ? createCanvas(w, h) : (this.canvasBuf ??= createCanvas(w, h));
    fg.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, w * h * 4), w, h), 0, 0);
    const tw = Math.max(8, Math.round(bw / 16)), th = Math.max(8, Math.round(bh / 16));
    const tiny = fresh ? createCanvas(tw, th) : (this.tinyBuf ??= createCanvas(tw, th));
    const tc = tiny.getContext("2d");
    const s = Math.max(tw / w, th / h);
    tc.filter = "blur(1.5px)";
    tc.drawImage(fg, (tw - w * s) / 2, (th - h * s) / 2, w * s, h * s);
    tc.filter = "none";
    tc.fillStyle = "rgba(0,0,0,0.18)"; tc.fillRect(0, 0, tw, th);
    return { canvas: fg, w, h, under: { img: tiny, w: bw, h: bh } };
  }

  /** a text clip with `reveal`: its graphemes or words come in one after another; the drawn canvas is kept by the (rounded) state of every unit, so a frame is a function of its time alone */
  private revealFrame(tl: number, text: string, st: TextStyle): Frame {
    const bad = revealIssues(this.c.reveal ?? {})[0]; // a hand-edited project.json is not validated on the way in: the lift sizes the canvas, so it is checked before any is made
    if (bad) throw new EditError(`clip '${this.c.id}': ${bad.message}${bad.hint ? " (" + bad.hint + ")" : ""}`, "bad_value");
    const spec = { ...A.REVEAL_DEFAULTS, ...this.c.reveal } as Required<A.RevealSpec>, k = this.k;
    const states = A.revealStates(spec, tl, revealCount(text, spec.unit, st.uppercase)).map((u) => ({ a: u.a, dy: u.dy * k }));
    const key = `v${spec.unit}|` + states.map((u) => u.a + ":" + u.dy).join(",");
    const mw = this.wrapWidth(text, 0);
    const cv = this.cache.getOr(key, () => renderText(text, st, mw, { units: { unit: spec.unit, states }, room: spec.rise * k * 1.3 }));
    return { canvas: cv, w: cv.width, h: cv.height };
  }

  private captionFrame(tl: number, m: A.Mods): Canvas | null {
    const c = this.c, words = this.words, pages = this.pages;
    if (!words.length) return null;
    const cur = this.spans.findIndex(([s, e]) => s <= tl && tl < e);
    if (cur < 0) return null;
    const pg = pages[cur];
    let active: number | null = null;
    pg.forEach((wi, j) => { if (words[wi].start <= tl) active = j; });
    const style = c.style ?? "karaoke";
    const st = this.textStyle();
    const text = pg.map((i) => words[i].text).join(" ");
    const mw = this.wrapWidth(text, cur, "84%", c.highlight_bg);
    const pageStart = words[pg[0]].start;
    if (style === "word") {
      const j = active ?? 0;
      const w = words[pg[j]];
      const since = tl - w.start;
      if (since < WORD_POP) m.scale *= 0.8 + 0.2 * ease("back_out", since / WORD_POP);
      return this.cache.getOr(`w${cur}|${j}`, () => renderText(w.text, st, mw, { activeWord: c.highlight_color ? 0 : null, highlightColor: c.highlight_color }));
    }
    if (tl - pageStart < PAGE_POP) m.scale *= 0.92 + 0.08 * ease("ease_out", (tl - pageStart) / PAGE_POP);
    if (style === "reveal") { const vis = (active ?? 0) + 1; return this.cache.getOr(`r${cur}|${vis}`, () => renderText(text, st, mw, { visibleWords: vis })); }
    if (style === "line") return this.cache.getOr(`l${cur}`, () => renderText(text, st, mw));
    return this.cache.getOr(`k${cur}|${active}`, () => renderText(text, st, mw, { activeWord: active, highlightColor: c.highlight_color ?? "#FFD60A", highlightBg: c.highlight_bg }));
  }

  private shapeSize() {
    const c = this.c, r = this.r, k = this.k;
    const size = c.size ?? [200, 200];
    const w = Math.max(1, Math.round(parseLen(size[0], r.W0) * k)), h = Math.max(1, Math.round(parseLen(size[1], r.H0) * k));
    const sw = c.stroke ? Number(c.stroke.width ?? 0) * k : 0;
    return { w, h, sw, width: Math.ceil(w + 2 * sw), height: Math.ceil(h + 2 * sw) };
  }

  private drawShape(): Canvas {
    const c = this.c, k = this.k, { w, h, sw, width, height } = this.shapeSize();
    const cv = createCanvas(width, height);
    const ctx = cv.getContext("2d");
    const shape: Shape = c.shape ?? "rect";
    if (shape === "arrow") {
      ctx.beginPath();
      const y0 = sw + h * 0.3, y1 = sw + h * 0.7, hx = sw + w * 0.6;
      ctx.moveTo(sw, y0); ctx.lineTo(hx, y0); ctx.lineTo(hx, sw); ctx.lineTo(sw + w, sw + h / 2); ctx.lineTo(hx, sw + h); ctx.lineTo(hx, y1); ctx.lineTo(sw, y1); ctx.closePath();
    } else shapePath(ctx, shape === "line" ? "rect" : shape, sw, sw, w, h, Number(c.radius ?? 0) * k);
    if (c.gradient) ctx.fillStyle = gradient(ctx, c.gradient, cv.width, cv.height);
    else ctx.fillStyle = css(c.fill ?? c.color ?? "white");
    ctx.fill();
    if (sw) { ctx.lineWidth = sw; ctx.strokeStyle = css(c.stroke.color ?? "black"); ctx.stroke(); }
    return cv;
  }

  private colorSize() {
    const c = this.c, r = this.r, k = r.k;
    const w = c.size ? Math.round(parseLen(c.size[0], r.W0) * k) : r.W, h = c.size ? Math.round(parseLen(c.size[1], r.H0) * k) : r.H;
    return { w, h };
  }

  private drawColor(): Canvas {
    const c = this.c, { w, h } = this.colorSize();
    const cv = createCanvas(w, h);
    const ctx = cv.getContext("2d");
    ctx.fillStyle = c.gradient ? gradient(ctx, c.gradient, w, h) : css(c.color ?? "black");
    ctx.fillRect(0, 0, w, h);
    return cv;
  }

  private closing = new Set<Promise<void>>(); // closes started and not yet done: a later close() waits for them too (the render loop closes a finished layer without waiting)
  private closeLater(c: Promise<void>) { this.closing.add(c); void c.finally(() => this.closing.delete(c)); }
  /** A drag's cached Renderer: a source opened before its proxy was built is closed once that is ready, so the next read opens one that reads the proxy. */
  useProxy() {
    if (!this.r.interactive || !this.r.retain || !this.src?.proxyArrived()) return;
    this.closeLater(this.src.close());
    this.src = undefined;
  }
  close(): Promise<void> {
    for (const c of [this.src?.close(), this.child?.close()]) if (c) this.closeLater(c);
    this.src = undefined; this.staticFr = undefined; this.child = undefined;
    return Promise.all(this.closing).then(() => {});
  }
}

/** the longest side a pinned clip's flat picture is drawn at */
const PIN_PIXELS = 4096;
const shadowCache = new WeakMap<Canvas, { key: string; canvas: Canvas; pad: number }>();
let shadowTmp: Canvas | null = null; // the sprite of a layer whose picture changes by itself: drawn at once and never kept, so one canvas serves every such shadow
/** Blurred, tinted silhouette of `img` (drawn at layer size + 2*pad). Rendered at reduced resolution: blur hides it. Not cacheable: valid until the next call. */
function shadowSprite(img: Canvas, color: string, blurPx: number, cacheable: boolean) {
  const key = `${color}|${blurPx.toFixed(1)}|${img.width}x${img.height}`;
  const hit = cacheable ? shadowCache.get(img) : undefined;
  if (hit && hit.key === key) return hit;
  const sigma = blurPx / 2, pad = Math.ceil(sigma * 3);
  const d = Math.max(1, Math.min(4, sigma / 3)); // downscale factor
  const w = Math.max(2, Math.ceil((img.width + 2 * pad) / d)), h = Math.max(2, Math.ceil((img.height + 2 * pad) / d));
  const reuse = !cacheable && shadowTmp?.width === w && shadowTmp.height === h;
  const cv = reuse ? shadowTmp! : createCanvas(w, h), ctx = cv.getContext("2d");
  if (reuse) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over"; ctx.clearRect(0, 0, w, h); }
  else if (!cacheable) shadowTmp = cv;
  if (sigma > 0.3) ctx.filter = `blur(${(sigma / d).toFixed(2)}px)`;
  ctx.drawImage(img, pad / d, pad / d, img.width / d, img.height / d);
  ctx.filter = "none";
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = color; ctx.fillRect(0, 0, w, h);
  const out = { key, canvas: cv, pad };
  if (cacheable) shadowCache.set(img, out);
  return out;
}

function gradient(ctx: SKRSContext2D, g: Dict, w: number, h: number) {
  const ang = (Number(g.angle ?? 90) * Math.PI) / 180;
  const dx = Math.sin(ang), dy = -Math.cos(ang);
  const span = Math.abs((w / 2) * dx) + Math.abs((h / 2) * dy);
  const gr = ctx.createLinearGradient(w / 2 - dx * span, h / 2 - dy * span, w / 2 + dx * span, h / 2 + dy * span);
  const cols: any[] = g.colors ?? ["#000", "#fff"];
  cols.forEach((col, i) => gr.addColorStop(cols.length === 1 ? 0 : i / (cols.length - 1), css(col)));
  return gr;
}

// ------------------------------------------------------------------ compositor
/** what animates a layer at one instant (Renderer.mods) */
interface LayerState { m: A.Mods; overlay: ReturnType<typeof A.transitionMods>; P: (p: string, d: number) => number; opacity: number }
/** where a layer's frame is drawn (Renderer.pose) */
interface Pose { sx: number; sy: number; cx: number; cy: number; rot: number }
/** a layer that moves within the shutter: its picture, the place it is drawn at, the corners it sweeps (canvas px) and the movements to average over */
interface Moving { L: Layer; fr: Frame; state: LayerState; pose: Pose; travel: number; steps: MB.Matrix[]; swept: [number, number][] }
/** The size a Renderer draws at (even sides). One function, so a layout worked out before drawing is the one drawn. */
const frameSize = (st: Timeline["settings"], scale: number) => ({ W: even(st.width * scale), H: even(st.height * scale) });
/** A sheet or strip tile: `tileW` wide, never wider than the timeline. */
const tileScale = (tl: Timeline, tileW: number) => Math.min(1, tileW / tl.settings.width);
export const tileSize = (tl: Timeline, tileW: number) => frameSize(tl.settings, tileScale(tl, tileW));
/** The scale review lays text out at for its safe-area check: the smallest scale whose boxes must stay safe. */

/** Whether hwaccel decode works, tried (videoToolbox) only when a drawn clip would use it: a video clip, on a visible track or in a compound, whose
 *  source is one hwDecodes names (2560x1440 or larger; 1920x1080 for HEVC). Footage that is only imported, or only heard, tries nothing. Awaited before a render plans its workers and before
 *  black-frame review takes its cache keys, so both see the decoder their reads will use. */
export function hwDecodeWorks(tl: Timeline): Promise<boolean> {
  const plays = (tracks: Timeline["tracks"]): boolean => tracks.some((tr) => !tr.hidden && (tr.kind ?? "video") !== "audio" && tr.clips.some((c) => c.enabled !== false &&
    (c.type === "video" ? hwDecodes(tl.assets[c.asset]?.codec, tl.assets[c.asset]?.width ?? 0, tl.assets[c.asset]?.height ?? 0) : c.type === "compound" && Array.isArray(c.tracks) && plays(c.tracks))));
  return HWACCEL && plays(tl.tracks) ? videoToolbox("decode") : Promise.resolve(true);
}

/** Intervals sorted by start, with the latest end of each balanced subtree at its midpoint.
 *  Return hits in the original draw order, including on unordered free tracks. */
function layerQuery(layers: Layer[]) {
  const order = layers.map((_, i) => i).sort((a, b) => layers[a].start - layers[b].start);
  const sorted = order.every((x, i) => x === i);
  const ends = new Float64Array(order.length);
  function build(lo: number, hi: number): number {
    if (lo >= hi) return -Infinity;
    const mid = (lo + hi) >>> 1;
    return ends[mid] = Math.max(layers[order[mid]].end, build(lo, mid), build(mid + 1, hi));
  }
  build(0, order.length);
  return (t: number) => {
    const hits: number[] = [];
    function visit(lo: number, hi: number) {
      if (lo >= hi) return;
      const mid = (lo + hi) >>> 1;
      if (t >= ends[mid] - 1e-9 || t < layers[order[lo]].start - 1e-9) return;
      visit(lo, mid);
      const l = layers[order[mid]];
      if (l.start - 1e-9 <= t && t < l.end - 1e-9) hits.push(order[mid]);
      visit(mid + 1, hi);
    }
    visit(0, order.length);
    if (!sorted) hits.sort((a, b) => a - b);
    return hits.map((i) => layers[i]);
  };
}

export class Renderer {
  private readonly query: (t: number) => Layer[];
  private readonly recent = new Set<Layer>();
  W0: number; H0: number; W: number; H: number; k: number; fps: number; duration: number;
  layers: Layer[] = [];
  canvas: Canvas; ctx: SKRSContext2D; bg: string; transparent: boolean; opaque: boolean;
  private layerCanvases = new Map<Layer, Canvas>();
  private pinSums?: Float32Array;
  /** seconds of this timeline the shutter is open, and the part of it that is shown (a compound plays part of its nested timeline) */
  shutter: number; plays: [number, number] = [0, Infinity];
  private blurCanvases: Canvas[] = [];
  /** skipText: text and captions clips get no layer (the black-frame scan judges the picture under them). Layout is still resolved on the whole timeline.
   *  A skipped clip ends its track's run like a gap, so the clip after it has no transition partner: the scan shows that clip alone, with no blend.
   *  retain: the editor's cached frame Renderer (frame-cache.ts): its sources keep their decoded frames in the frame store, so a seek back needs no new decoder (frame-store.ts).
   *  interactive: the pictures are a quick Play's or a drag's, not exact ones: a source may be converted and graded after it is made smaller (media.ts colourAfterResize). */
  constructor(public tl: Timeline, scale = 1, public readonly skipText = false, public readonly interactive = false, public readonly retain = false) {
    resolve(tl);
    const st = tl.settings;
    this.W0 = st.width; this.H0 = st.height;
    ({ W: this.W, H: this.H } = frameSize(st, scale));
    this.k = this.W / this.W0;
    this.fps = Number(st.fps);
    this.shutter = MB.SHUTTER_FRAMES / this.fps;
    this.bg = css(st.background ?? "#000000");
    const alpha = parseColor(st.background ?? "#000000")[3];
    this.transparent = alpha === 0;
    this.opaque = alpha === 255;
    this.duration = totalDuration(tl);
    this.canvas = createCanvas(this.W, this.H);
    this.ctx = this.canvas.getContext("2d");
    for (const tr of tl.tracks) {
      const of = new Map<Clip, Layer>();
      for (const { clip, start, duration, prev } of visualPlan(tr, skipText)) {
        const layer = new Layer(this, tr, clip, start, duration);
        if (prev) { layer.prev = of.get(prev)!; layer.prev.next.push(layer); }
        of.set(clip, layer);
        this.layers.push(layer);
        if (layer.blurs) layer.jumps = MB.jumps(clip, duration);
      }
    }
    this.query = layerQuery(this.layers);
  }


  /** layers visible at time t */
  live(t: number) { return this.query(t); }
  /** start decoding every visible media layer at t in parallel (FFmpeg processes); compounds warm their children. An aborted call settles once no read it started is running. */
  async warm(t: number, active = this.live(t), signal?: AbortSignal) {
    for (const L of active) { this.recent.add(L); L.useProxy(); } // before any read, so the first one after a proxy is built is already from it
    const live = active.filter((L) => L.type === "video" || L.type === "image" || L.type === "compound");
    if (!(live.length > 1 || live.some((L) => L.type === "compound"))) return;
    const reads = live.map((L) => L.warm(t - L.start, signal));
    try { await Promise.all(reads); }
    catch (e) {
      if (signal?.aborted) await Promise.allSettled(reads);
      throw e;
    }
  }

  /** Closes every layer's decoders; resolves once they have exited. A call that ends with its renderer awaits this, so it leaves no decoder holding a file. */
  closed = false; // set by close(): a frame still in flight (an aborted render does not wait for it) starts no decoder after it; a layer the loop evicts stays reusable
  close(): Promise<void> { this.closed = true; const done = Promise.all(this.layers.map((L) => L.close())).then(() => {}); this.layerCanvases.clear(); this.blurCanvases = []; return done; }

  private center(c: Clip, lw: number, lh: number): [number, number] {
    const { W0, H0, k, W, H } = this;
    const pos: string | undefined = c.position;
    const mn = Math.min(W0, H0);
    const [mx, my = mx] = typeof c.margin === "string" ? c.margin.trim().split(/\s+/) : [c.margin]; // "x y": the left/right and the top/bottom distance
    const mgx = parseLen(mx, mn, pos ? 0.06 * mn : 0) * k, mgy = parseLen(my, mn, pos ? 0.06 * mn : 0) * k;
    let cx = W / 2, cy = H / 2;
    if (c.type === "captions" && !pos && c.y === undefined) { // a tall page rises so its box ends above the full-width bottom UI zone, or the title area where there is none
      const z = safeZones(W0, H0), bar = z.ui.find(([, , uy, uw, uh]) => uw >= W0 && uy + uh >= H0);
      cy = Math.min(H * (H > W ? 0.7 : 0.84), (bar ? bar[2] : z.title[1] + z.title[3]) * k - lh / 2);
    }
    if (pos) {
      if (pos.includes("top")) cy = mgy + lh / 2;
      if (pos.includes("bottom")) cy = H - mgy - lh / 2;
      if (pos.includes("left")) cx = mgx + lw / 2;
      if (pos.includes("right")) cx = W - mgx - lw / 2;
    }
    if (c.x !== undefined) cx = parseLen(c.x, W0) * k;
    if (c.y !== undefined) cy = parseLen(c.y, H0) * k;
    return [cx, cy];
  }

  private trans(L: Layer): [Transition, number, Easing | undefined] | null {
    const spec = transitionOf(L.c);
    if (!spec || !L.prev) return null;
    const d = transitionSpan(spec.duration, L.dur, L.prev.dur);
    return d > 0 ? [spec.type as Transition, d, spec.ease] : null;
  }

  /** The picture at t. An abort rejects with the signal's reason, leaving the renderer usable: the canvas is drawn anew by the next call. */
  async frame(t: number, guides = false, signal?: AbortSignal): Promise<Canvas> {
    const { ctx, W, H } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over"; ctx.filter = "none";
    if (!this.opaque) ctx.clearRect(0, 0, W, H);
    if (!this.transparent) { ctx.fillStyle = this.bg; ctx.fillRect(0, 0, W, H); }
    const active = this.live(t);
    for (const L of this.recent) {
      if (t < L.start - 1e-9 || t >= L.end - 1e-9) this.layerCanvases.delete(L);
      if (t > L.end + 1 || t < L.start - 1) { L.close(); this.recent.delete(L); }
    }
    await this.warm(t, active, signal);
    let group: Moving[] = []; // neighbours that move as one, waiting to be blurred together
    const drawGroup = () => { if (group.length) this.paintMoving(t, group); group = []; };
    for (const L of active) {
      signal?.throwIfAborted();
      const state = this.mods(L, t);
      let fr: Frame | null = null, moving: Moving | null = null, shutter: [number, number] | undefined;
      if (state.opacity > A.OPACITY_EPS) {
        const span = L.blurs ? this.span(L, t) : undefined, scale = state.m.scale;
        fr = await L.frame(t - L.start, state.m, signal, span);
        // a caption's pop scales it while its picture is made: every instant of the shutter shows it at that size
        if (L.pin) shutter = span; // a pinned clip blurs its own shape (paintPinned), never as part of a group
        else if (fr && span) moving = this.movement(L, span, fr, state, scale ? state.m.scale / scale : 1);
      }
      if (moving) {
        if (group.length && !this.movesAs(group[group.length - 1], moving)) drawGroup();
        group.push(moving);
        if (state.overlay) { drawGroup(); this.overlay(state.overlay); }
        continue;
      }
      drawGroup();
      if (fr) this.paint(L, t - L.start, fr, state, undefined, shutter);
      if (state.overlay) this.overlay(state.overlay);
    }
    drawGroup();
    const gfx = this.tl.settings.effects;
    if (gfx?.length) {
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over"; ctx.filter = "none";
      const r = applyEffects(this.canvas, gfx, t, this.fps, this.k, 41, true);
      if (r.opacity < 1) { if (this.transparent) ctx.clearRect(0, 0, W, H); else { ctx.fillStyle = this.bg; ctx.fillRect(0, 0, W, H); } }
      else if (r.canvas !== this.canvas) ctx.drawImage(r.canvas, 0, 0);
    }
    if (guides) this.guides();
    return this.canvas;
  }

  /** the clip-local shutter of layer L at timeline time t: inside the clip, the part of its timeline that is shown, and one continuous movement */
  private span(L: Layer, t: number): [number, number] {
    const breaks = [...L.jumps];
    // an outgoing clip that plays on past a transition goes back to its own place as the transition ends
    for (const N of L.next) { const tn = this.trans(N); if (tn) breaks.push({ at: N.start + tn[1] - L.start, after: false }); }
    // on the hold curve its own transition shows it at its place only once it is over
    const own = this.trans(L);
    if (own?.[2] === "hold") breaks.push({ at: own[1], after: false });
    return MB.shutterSpan(t - L.start, this.shutter, Math.max(0, this.plays[0] - L.start), Math.min(L.dur, this.plays[1] - L.start), breaks);
  }

  /** How L's picture moves within the shutter [a, b], or null when it stays put (under MB.instants' threshold) and is drawn sharp. */
  private movement(L: Layer, [a, b]: [number, number], fr: Frame, state: LayerState, pop: number): Moving | null {
    if (!(b > a)) return null;
    const place = (at: number) => {
      const { m, P } = this.mods(L, L.start + at);
      m.scale *= pop;
      return this.pose(L, at, fr, m, P);
    };
    const matrix = (p: Pose) => MB.placing(p.sx, p.sy, p.cx, p.cy, p.rot);
    const w = (fr.under ? fr.under.w : fr.w) / 2, h = (fr.under ? fr.under.h : fr.h) / 2;
    const corners: [number, number][] = [[-w, -h], [w, -h], [-w, h], [w, h]];
    const path = [a, (a + b) / 2, b].map((at) => matrix(place(at)));
    let travel = 0, leading = corners[0];
    for (const corner of corners) {
      const [p, q, r] = path.map((m) => MB.moved(m, ...corner)), d = Math.hypot(q[0] - p[0], q[1] - p[1]) + Math.hypot(r[0] - q[0], r[1] - q[1]);
      if (d > travel) { travel = d; leading = corner; }
    }
    const n = MB.instants(travel);
    if (n === 1) return null;
    // draw at the end where the picture is larger and move from there, so a clip growing from nothing is only ever shrunk
    const back = MB.area(path[0]) < MB.area(path[2]), at = (i: number) => a + (b - a) * ((back ? n - 1 - i : i) + 0.5) / n;
    const poses = MB.inOrder(Array.from({ length: n }, (_, i) => place(at(i))), (p) => MB.moved(matrix(p), ...leading)), matrices = poses.map(matrix), pose = poses[0];
    if (matrices.some((m) => !(MB.area(m) > 1e-8))) return null;
    const steps = MB.passes(matrices);
    return { L, fr, state, pose, travel, steps, swept: matrices.flatMap((m) => corners.map(([x, y]) => MB.moved(m, x, y))) };
  }

  /** Whether two neighbours in draw order move as one picture (the two sides of a push): blurred apart, what is under them would show between them. */
  private movesAs(p: Moving, q: Moving): boolean {
    if (p.steps.length !== q.steps.length || (p.L.c.blend ?? "normal") !== "normal" || (q.L.c.blend ?? "normal") !== "normal") return false;
    return p.steps.every((x, i) => [[0, 0], [this.W, 0], [0, this.H], [this.W, this.H]].every(([u, v]) => {
      const [ax, ay] = MB.moved(x, u, v), [bx, by] = MB.moved(q.steps[i], u, v);
      return Math.hypot(ax - bx, ay - by) <= 0.5;
    }));
  }

  private blurCanvas(i: number, w: number, h: number): Canvas {
    let c = this.blurCanvases[i];
    if (!c || c.width < w || c.height < h) c = this.blurCanvases[i] = createCanvas(Math.max(w, c?.width ?? 0), Math.max(h, c?.height ?? 0));
    return c;
  }

  /** Draw the layers of one movement into a picture of the box they sweep, average it over the shutter, and put it on the frame. */
  private paintMoving(t: number, group: Moving[]) {
    let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity, pad = 0, travel = 0;
    for (const { L, fr, state, swept, travel: d } of group) {
      // what reaches past the layer's box: the blurred background's margin, a shadow, an outline, a blur
      const sh = L.c.shadow === true ? {} : L.c.shadow;
      const shadow = sh ? (Math.max(Math.abs(Number(sh.x ?? SHADOW.x)), Math.abs(Number(sh.y ?? SHADOW.y))) + 2 * Number(sh.blur ?? SHADOW.blur)) * this.k : 0;
      const line = L.c.border ? Number(L.c.border.width ?? 4) * this.k * L.q : 0;
      const soft = 3 * (state.P("blur", 0) * this.k + state.m.blur);
      pad = Math.max(pad, 4 + shadow + line + soft + (fr.under ? 0.1 * Math.max(fr.under.w, fr.under.h) : 0));
      travel = Math.max(travel, d);
      for (const [x, y] of swept) { X0 = Math.min(X0, x); Y0 = Math.min(Y0, y); X1 = Math.max(X1, x); Y1 = Math.max(Y1, y); }
    }
    // no more than what can move into the frame, and never more than a frame's length beyond it (a clip thrown further leaves only a faint trail there)
    const reach = Math.min(Math.ceil(travel + pad), Math.max(this.W, this.H));
    X0 = Math.floor(Math.max(X0 - pad, -reach)); Y0 = Math.floor(Math.max(Y0 - pad, -reach)); X1 = Math.ceil(Math.min(X1 + pad, this.W + reach)); Y1 = Math.ceil(Math.min(Y1 + pad, this.H + reach));
    const w = X1 - X0, h = Y1 - Y0;
    if (!(w > 0 && h > 0)) return;
    const first = this.blurCanvas(0, w, h), x = first.getContext("2d");
    x.save();
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, first.width, first.height);
    x.beginPath(); x.rect(0, 0, w, h); x.clip();
    x.translate(-X0, -Y0);
    for (const g of group) this.paint(g.L, t - g.L.start, g.fr, g.state, { ctx: x, pose: g.pose });
    x.restore();
    const out = MB.average(first, this.blurCanvas(1, w, h), w, h, X0, Y0, group[0].steps);
    const { ctx } = this;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = BLEND[(group[0].L.c.blend ?? "normal") as Blend];
    ctx.drawImage(out, 0, 0, w, h, X0, Y0, w, h);
    ctx.restore();
  }

  /** into: draw into the picture of a moving group, at the place the clip holds at one end of the shutter (its blend mode applies when the group is put on the frame) */
  private paint(L: Layer, tl: number, fr: Frame, { m, P, opacity }: LayerState, into?: { ctx: SKRSContext2D; pose: Pose }, shutter?: [number, number]) {
    const { W, H } = this, c = L.c, ctx = into?.ctx ?? this.ctx;
    const { sx, sy, cx, cy, rot } = into?.pose ?? this.pose(L, tl, fr, m, P);
    const blur = P("blur", 0) * this.k + m.blur;
    const blend = into ? "normal" : c.blend ?? "normal";
    const fx = [...(c.effects || []), ...m.fx.map((f) => ({ type: f.type, intensity: f.p, p: f.p }))];
    const simple = Math.abs(rot) < 1e-3 && Math.abs(sx - 1) < 1e-3 && Math.abs(sy - 1) < 1e-3;
    // fast path: opaque full-canvas frame, nothing fancy -> raw copy
    if (fr.buf && !into && L.opaque && simple && opacity >= 1 - A.OPACITY_EPS && blend === "normal" && !m.masks.length && !fx.length && !c.mask
      && !c.radius && !c.shadow && !c.border && blur < 0.5 && fr.w === W && fr.h === H && Math.abs(cx - W / 2) < 0.5 && Math.abs(cy - H / 2) < 0.5) {
      ctx.putImageData(new ImageData(new Uint8ClampedArray(fr.buf.buffer, fr.buf.byteOffset, W * H * 4), W, H), 0, 0);
      return;
    }
    // pinned footage with nothing drawn on its flat picture: warp the decoded pixels themselves
    if (L.pin && fr.buf && !fx.length && !c.mask && !c.radius && !c.border && L.flat?.[0] === fr.w && L.flat[1] === fr.h)
      return this.paintPinned(L, tl, fr.buf, m, opacity, blend, blur, shutter);
    let img: Canvas;
    if (fr.canvas) img = fr.canvas;
    else {
      let lc = this.layerCanvases.get(L);
      if (!lc || lc.width !== fr.w || lc.height !== fr.h) { lc = createCanvas(fr.w, fr.h); this.layerCanvases.set(L, lc); }
      lc.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(fr.buf!.buffer, fr.buf!.byteOffset, fr.w * fr.h * 4), fr.w, fr.h), 0, 0);
      img = lc;
    }
    const mutable = !fr.static && (!!fr.buf || L.type === "video"); // per-frame canvases may be modified in place
    let slot = 2; // scratch slots this layer's effects and mask draw into, one after another: none overwrites a canvas still in use
    if (fx.length) { const r = applyEffects(img, fx, tl, this.fps, this.k * L.q, slot, mutable); img = r.canvas; opacity *= r.opacity; slot = r.next; }
    if (c.mask) img = applyMask(img, c.mask, this.k * L.q, slot, !fx.length && !!fr.static);
    const stable = !fx.length && (c.mask ? !!fr.static : (!!fr.static || ["text", "captions", "shape", "color"].includes(L.type))); // canvas content fixed -> cacheable (drawn types whose picture does not change by itself)
    if (L.pin) return this.paintPinned(L, tl, img, m, opacity, blend, blur, shutter, stable);
    this.draw(ctx, img, c, cx, cy, sx, sy, rot, opacity, blend, blur, m.masks, L.q, fr.under, L.opaque && !c.mask, stable);
  }

  /** what animates layer L at timeline time t: its motion, entrance/exit and transitions (in, and out into the next clips), the transition's solid overlay, and its keyframed fields */
  private mods(L: Layer, t: number): LayerState {
    const { W, H } = this, c = L.c, tl = t - L.start, m = new A.Mods(), kf = c.keyframes || {};
    const P = (p: string, d: number) => (kf[p] ? A.kfValue(kf[p], tl) : Number(c[p] ?? d));
    A.motionMods(c, tl, L.dur, m, W, H);
    A.enterExit(c, tl, L.dur, m, W, H);
    let overlay: ReturnType<typeof A.transitionMods> = null;
    const tr = this.trans(L);
    if (tr && tl < tr[1]) overlay = A.transitionMods(tr[0], A.transitionProgress(tr[2], tl, tr[1]), m, null, W, H);
    for (const N of L.next) {
      const tn = this.trans(N);
      if (tn && N.start - 1e-9 <= t && t < N.start + tn[1]) A.transitionMods(tn[0], A.transitionProgress(tn[2], t - N.start, tn[1]), new A.Mods(), m, W, H);
    }
    return { m, overlay, P, opacity: P("opacity", 1) * m.opacity };
  }

  /** a pinned clip's shape at clip-local time tl with its animation: enter/exit, motion and transitions move, turn and resize it about the point of
   *  the surface that is the picture's centre */
  private animatedQuad(L: Layer, tl: number, m: A.Mods): Pin.Quad {
    const q = L.pinnedAt(tl);
    const sx = m.scale * m.sx, sy = m.scale * m.sy;
    if (sx === 1 && sy === 1 && !m.rotation && !m.dx && !m.dy) return q;
    const [cx, cy] = Pin.project(Pin.squareTo(q), 0.5, 0.5)!, a = (m.rotation * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
    return q.map(([x, y]) => { const u = (x - cx) * sx, v = (y - cy) * sy; return [cx + u * cos - v * sin + m.dx, cy + u * sin + v * cos + m.dy]; }) as Pin.Quad;
  }

  /** Lay a pinned clip's flat picture (`src`: the drawn canvas, to get its border and rounded corners here; or the decoded pixels of footage that needs
   *  neither) on its shape, averaged over the shutter when the shape moves under motion blur, then put it on the frame with the clip's shadow, blur, blend,
   *  opacity and transition masks. `stable`: the canvas is one whose content never changes, so its pixels, and the warp while nothing moves, are kept. */
  private paintPinned(L: Layer, tl: number, src: Canvas | Buffer, m: A.Mods, opacity: number, blend: string, blur: number, shutter?: [number, number], stable = false) {
    const c = L.c, k = this.k * L.q, [bw, bh] = L.flat ?? [(src as Canvas).width, (src as Canvas).height];
    const pad = c.border ? Math.ceil((Number(c.border.width ?? 4) * k) / 2) + 1 : 0;
    const placed = (quad: Pin.Quad) => (Pin.shapeArea(quad) >= 1 ? Pin.placing(quad, bw, bh, pad) : null);
    let places = [placed(this.animatedQuad(L, tl, m))];
    if (shutter && shutter[1] > shutter[0]) {
      const [a, b] = shutter, at = (t: number) => this.animatedQuad(L, t, this.mods(L, L.start + t).m);
      const [p, q, r] = [a, (a + b) / 2, b].map(at);
      const n = MB.instants(Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(q[i][0] - p[i][0], q[i][1] - p[i][1]) + Math.hypot(r[i][0] - q[i][0], r[i][1] - q[i][1]))));
      if (n > 1) places = Array.from({ length: n }, (_, i) => placed(at(a + ((b - a) * (i + 0.5)) / n)));
    }
    const shown = places.filter((p) => !!p), rect = shown.length ? Pin.coverRect(shown, this.W, this.H) : null;
    if (!rect) return;
    const [x0, y0, w, h] = rect, key = stable ? JSON.stringify([rect, places.length, shown.map((p) => p.outline)]) : "";
    let warped = L.warped;
    if (!key || warped?.key !== key || warped.of !== src) {
      const picture = this.flatPicture(L, src, bw, bh, pad, stable);
      const sums = this.pinSums && this.pinSums.length >= w * h * 4 ? this.pinSums.subarray(0, w * h * 4) : (this.pinSums = new Float32Array(w * h * 4));
      sums.fill(0);
      for (const p of shown) Pin.warp(picture, p, sums, rect, 1 / places.length);
      const pixels = new ImageData(w, h);
      Pin.unpremultiply(sums, pixels.data);
      const canvas = warped && warped.canvas.width === w && warped.canvas.height === h ? warped.canvas : createCanvas(w, h);
      canvas.getContext("2d").putImageData(pixels, 0, 0);
      warped = L.warped = { canvas, of: src, key };
    }
    this.draw(this.ctx, warped.canvas, { ...c, radius: 0, border: undefined, mask: undefined }, x0 + w / 2, y0 + h / 2, 1, 1, 0, opacity, blend, blur, m.masks, 1);
  }

  /** the flat picture that is laid on the shape, as pixels: `src` in its box, with the border and rounded corners drawn around it */
  private flatPicture(L: Layer, src: Canvas | Buffer, bw: number, bh: number, pad: number, stable: boolean): Pin.Picture {
    if (Buffer.isBuffer(src)) return new Pin.Picture(src, bw, bh);
    if (stable && L.pictured?.of === src) return L.pictured.picture;
    let flat = src;
    if (pad || L.c.radius || src.width !== bw || src.height !== bh) {
      flat = L.flatCanvas ??= createCanvas(bw + 2 * pad, bh + 2 * pad);
      const x = flat.getContext("2d");
      x.clearRect(0, 0, flat.width, flat.height);
      this.draw(x, src, { ...L.c, shadow: undefined }, pad + bw / 2, pad + bh / 2, 1, 1, 0, 1, "normal", 0, [], L.q);
    }
    const picture = new Pin.Picture(flat.getContext("2d").getImageData(0, 0, flat.width, flat.height).data, flat.width, flat.height);
    if (stable) L.pictured = { of: src, picture };
    return picture;
  }

  /** where frame() draws layer L's frame: its centre, its scale per axis (negative mirrors; per layer px) and its rotation (degrees) */
  private pose(L: Layer, tl: number, fr: Frame, m: A.Mods, P: (p: string, d: number) => number) {
    const base = P("scale", 1);
    const sx = base * P("scale_x", 1) * m.scale * m.sx / L.q, sy = base * P("scale_y", 1) * m.scale * m.sy / L.q;
    const [x, y] = this.place(L, tl, fr);
    return { sx, sy, cx: x + m.dx, cy: y + m.dy, rot: P("rotation", 0) + m.rotation };
  }

  /** layer centre + size in canvas px at clip-local tl from layout fields and keyframes (no enter/exit/motion/transition) */
  private place(L: Layer, tl: number, fr: Frame): [number, number, number, number] {
    const c = L.c, kf = c.keyframes || {};
    const P = (p: string, d: number) => (kf[p] ? A.kfValue(kf[p], tl) : Number(c[p] ?? d));
    const base = P("scale", 1);
    const w = ((fr.under ? fr.under.w : fr.w) * base * P("scale_x", 1)) / L.q, h = ((fr.under ? fr.under.h : fr.h) * base * P("scale_y", 1)) / L.q;
    let [cx, cy] = this.center(c, w, h);
    if (kf.x) cx = A.kfValue(kf.x, tl) * this.k;
    if (kf.y) cy = A.kfValue(kf.y, tl) * this.k;
    return [cx, cy, w, h];
  }

  private regionHit(L: Layer, t: number, X0: number, Y0: number, X1: number, Y1: number) {
    const tl = t - L.start, { m, P, opacity } = this.mods(L, t);
    if (opacity <= A.OPACITY_EPS) return null;
    const fr = L.boundsFrame(tl, m);
    if (!fr) return null;
    if (L.pin) {
      const q = this.animatedQuad(L, tl, m), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
      return Math.max(...xs) > X0 && Math.min(...xs) < X1 && Math.max(...ys) > Y0 && Math.min(...ys) < Y1 ? true : null;
    }
    const { sx, sy, cx, cy, rot } = this.pose(L, tl, fr, m, P), a = (rot * Math.PI) / 180;
    const hw = fr.w * Math.abs(sx) / 2, hh = fr.h * Math.abs(sy) / 2;
    if (!(hw > 0 && hh > 0) || !boxMeetsRect(cx, cy, hw, hh, Math.cos(a), Math.sin(a), X0, Y0, X1, Y1)) return null;
    return true;
  }

  /** Sheet planning owns this renderer. Paint only the layer being checked, without a background. */
  private probePixels(L: Layer, t: number, state = this.mods(L, t)) {
    const tl = t - L.start;
    if (state.opacity <= A.OPACITY_EPS) return null;
    if (state.m.fx.some((f) => f.type === "glitch" && !glitchRng(tl, this.fps, f.p))) return null;
    const fr = L.probeFrame(tl, state.m);
    if (!fr) return null;
    this.ctx.clearRect(0, 0, this.W, this.H);
    this.paint(L, tl, fr, state);
    return this.canvas.data();
  }

  /** Whether L draws at t: null when it does not, else the alpha of the transition's overlay (0 without one). An overlay too dense for any picture to show counts as not drawn. */
  onCanvas(L: Layer, t: number, prev?: Layer): number | null {
    const state = this.mods(L, t), { overlay, m } = state;
    // A cut shows just one side.
    const side = prev && m.cut === "from" ? prev : L;
    const ink = this.probePixels(side, t, side === L ? state : undefined);
    if (!ink) return null;
    if (overlay) {
      if (255 * (1 - overlay[1]) <= 10) return null;
      for (let i = 3; i < ink.length; i += 4) if (ink[i] > 2) return overlay[1];
      return null;
    }
    let i = 3;
    while (i < ink.length && ink[i] <= 2) i += 4;
    if (i >= ink.length) return null;
    if (!prev || m.cut) return 0;
    // Under source-over, incoming pixels whose alpha is known to be opaque can entirely cover the outgoing layer.
    const from = this.probePixels(prev, t);
    if (!from) return null;
    const covers = (L.c.blend ?? "normal") === "normal"
      && (!STAND_IN.has(L.type) || ((L.type === "video" || L.type === "image") && isOpaqueClip(this.tl, { ...L.c, fit: "cover" })));
    for (let j = 3; j < from.length; j += 4) if (from[j] * (covers ? 1 - ink[j] / 255 : 1) > 2) return 0;
    return null;
  }

  /** The clips drawn at timeline time t whose layout box after animation meets the region [x, y, w, h] (0..1 of the frame), top first:
   *  each with its clip time and, for a video, the source second its picture comes from (render's own mapping: speed or ramp, reverse, freeze, loop). */
  async clipsAt(t: number, region: [number, number, number, number]): Promise<{ id: string; type: string; track: string; clip_t: number; source_t: number | null }[]> {
    const [rx, ry, rw, rh] = region, X0 = rx * this.W, Y0 = ry * this.H, X1 = (rx + rw) * this.W, Y1 = (ry + rh) * this.H, out = [];
    for (const L of this.live(t).reverse()) {
      if (!this.regionHit(L, t, X0, Y0, X1, Y1)) continue;
      const tl = t - L.start;
      out.push({ id: L.c.id, type: L.type, track: L.track.id, clip_t: +tl.toFixed(3), source_t: L.type === "video" ? +L.sourceAt(tl).toFixed(3) : null });
    }
    return out;
  }

  /** The centre [x, y] in project px where clip `id` is placed at its clip-local time tl (layout and x/y keys, before animation), or null when it draws nothing then. */
  async placedCentre(id: string, tl: number): Promise<[number, number] | null> {
    const L = this.layers.find((x) => x.c.id === id), b = L && (await this.layoutBox(L, tl));
    return b ? [(b[0] + b[2] / 2) / this.k, (b[1] + b[3] / 2) / this.k] : null;
  }

  /** The shape clip `id` has at clip-local time tl as placed (project px, turned about its centre) and its box before scale: what pinning it starts
   *  from; null when it is not drawn. */
  async placedShape(id: string, tl: number): Promise<{ quad: Pin.Quad; box: [number, number] } | null> {
    const L = this.layers.find((x) => x.c.id === id), b = L && tl < L.dur && (await this.layoutBox(L, tl));
    if (!L || !b) return null;
    const kf = L.c.keyframes || {}, P = (p: string, d: number) => (kf[p] ? A.kfValue(kf[p], tl) : Number(L.c[p] ?? d));
    const [x, y, w, h] = b.map((v) => v / this.k), a = (P("rotation", 0) * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
    const quad = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [x + w / 2 + (i * w * cos - j * h * sin) / 2, y + h / 2 + (i * w * sin + j * h * cos) / 2]) as Pin.Quad;
    return { quad, box: [w / (P("scale", 1) * P("scale_x", 1)), h / (P("scale", 1) * P("scale_y", 1))] };
  }

  /** Layout box [x, y, w, h] in canvas px of layer L at clip-local time tl (as placed, before animation). */
  async layoutBox(L: Layer, tl: number): Promise<[number, number, number, number] | null> {
    if (L.pin) { // the box around the pinned shape
      const q = L.pinnedAt(tl), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]), x = Math.min(...xs), y = Math.min(...ys);
      return [x, y, Math.max(...xs) - x, Math.max(...ys) - y];
    }
    const fr = await L.frame(tl, new A.Mods());
    if (!fr) return null;
    const [cx, cy, w, h] = this.place(L, tl, fr);
    return [cx - w / 2, cy - h / 2, w, h];
  }

  private overlay([col, a]: [[number, number, number], number]) {
    if (a <= A.OPACITY_EPS) return;
    const ctx = this.ctx;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},${a})`; ctx.fillRect(0, 0, this.W, this.H);
    ctx.restore();
  }

  private draw(ctx: SKRSContext2D, img: Canvas, c: Clip, cx: number, cy: number, sx: number, sy: number, rot: number, opacity: number, blend: string,
    blur: number, masks: any[], q: number, under?: { img: Canvas; w: number; h: number }, opaque = false, stable = false) {
    const lw = under ? under.w : img.width, lh = under ? under.h : img.height;
    if (Math.abs(sx) < 1e-4 || Math.abs(sy) < 1e-4) return;
    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, opacity));
    ctx.globalCompositeOperation = BLEND[blend as Blend]; // validate refuses other names
    if (masks.length) { // transition masks in canvas space over the layer's bounding box
      const a = (rot * Math.PI) / 180, ca = Math.abs(Math.cos(a)), sa = Math.abs(Math.sin(a));
      const bw = lw * Math.abs(sx) * ca + lh * Math.abs(sy) * sa, bh = lw * Math.abs(sx) * sa + lh * Math.abs(sy) * ca;
      const x0 = cx - bw / 2, y0 = cy - bh / 2;
      ctx.beginPath();
      for (const mk of masks) {
        if (mk.kind === "wipe") {
          const p = mk.p;
          if (mk.dir === "left") ctx.rect(x0 + bw * (1 - p), y0, bw * p, bh);
          else if (mk.dir === "right") ctx.rect(x0, y0, bw * p, bh);
          else if (mk.dir === "up") ctx.rect(x0, y0 + bh * (1 - p), bw, bh * p);
          else ctx.rect(x0, y0, bw, bh * p);
        } else if (mk.kind === "circle") ctx.arc(cx, cy, Math.max(0.01, (mk.p * Math.hypot(bw, bh)) / 2), 0, Math.PI * 2);
      }
      ctx.clip();
    }
    ctx.translate(cx, cy);
    if (rot) ctx.rotate((rot * Math.PI) / 180);
    ctx.scale(sx, sy);
    if (blur > 0.5) ctx.filter = `blur(${(blur / Math.max(1e-3, Math.abs(sx))).toFixed(2)}px)`;
    const radius = c.radius ? Number(c.radius) * this.k * q : 0;
    const sh = c.shadow === true ? {} : c.shadow;
    if (sh) {
      // Skia blurs a drawImage shadow at full resolution every frame (~50 ms at 1080p). Opaque boxes use the analytic
      // rounded-rect shadow; everything else draws a low-res blurred silhouette, cached per source canvas.
      const sb = Number(sh.blur ?? SHADOW.blur) * this.k, ox = Number(sh.x ?? SHADOW.x) * this.k / sx, oy = Number(sh.y ?? SHADOW.y) * this.k / sy;
      if (opaque || radius) {
        ctx.shadowColor = css(sh.color ?? SHADOW.color); ctx.shadowBlur = sb;
        ctx.shadowOffsetX = Number(sh.x ?? SHADOW.x) * this.k; ctx.shadowOffsetY = Number(sh.y ?? SHADOW.y) * this.k;
        ctx.fillStyle = "#000"; ctx.beginPath(); ctx.roundRect(-lw / 2, -lh / 2, lw, lh, radius); ctx.fill(); ctx.shadowColor = "transparent";
      } else {
        const sp = shadowSprite(img, css(sh.color ?? SHADOW.color), sb / Math.max(1e-3, Math.abs(sx)), stable);
        ctx.drawImage(sp.canvas, -lw / 2 - sp.pad + ox, -lh / 2 - sp.pad + oy, lw + 2 * sp.pad, lh + 2 * sp.pad);
      }
    }
    if (radius) { ctx.beginPath(); ctx.roundRect(-lw / 2, -lh / 2, lw, lh, radius); ctx.clip(); }
    if (under) {
      ctx.drawImage(under.img, -lw * 0.55, -lh * 0.55, lw * 1.1, lh * 1.1);
      ctx.drawImage(img, -img.width / 2, -img.height / 2);
    } else ctx.drawImage(img, -lw / 2, -lh / 2);
    ctx.shadowColor = "transparent";
    if (c.border) {
      ctx.filter = "none";
      ctx.lineWidth = Number(c.border.width ?? 4) * this.k * q;
      ctx.strokeStyle = css(c.border.color ?? "white");
      const mk = typeof c.mask === "string" ? { shape: c.mask } : c.mask, mshape: Mask = mk?.shape ?? "rect";
      if (mk && mshape !== "linear" && mshape !== "mirror" && !mk.invert) {
        const mw = Number(mk.width ?? 1) * lw, mh = Number(mk.height ?? 1) * lh;
        shapePath(ctx, mshape, -lw / 2 + Number(mk.x ?? 0.5) * lw - mw / 2, -lh / 2 + Number(mk.y ?? 0.5) * lh - mh / 2, mw, mh, Number(mk.radius ?? 0) * this.k * q);
      } else { ctx.beginPath(); ctx.roundRect(-lw / 2, -lh / 2, lw, lh, radius); }
      ctx.stroke();
    }
    ctx.restore();
  }

  private guides() {
    const { ctx, W, H } = this;
    const z = safeZones(W, H);
    ctx.save();
    ctx.fillStyle = "rgba(255,0,80,0.25)";
    for (const [, x, y, w, h] of z.ui) ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "rgba(0,255,255,0.9)"; ctx.lineWidth = Math.max(1, W / 600);
    ctx.strokeRect(...z.title);
    ctx.restore();
  }

  /** RGBA bytes of the current canvas (opaque). */
  pixels(): Buffer {
    const d = this.ctx.getImageData(0, 0, this.W, this.H).data;
    return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  }
}

/** Whether the box centred at (cx, cy) with half sides hw, hh turned by the angle of (cos, sin) meets the axis-aligned rectangle [X0, X1] x [Y0, Y1]
 *  (separating axes: the rectangle's two and the box's two) */
function boxMeetsRect(cx: number, cy: number, hw: number, hh: number, cos: number, sin: number, X0: number, Y0: number, X1: number, Y1: number): boolean {
  const ex = hw * Math.abs(cos) + hh * Math.abs(sin), ey = hw * Math.abs(sin) + hh * Math.abs(cos);
  if (cx + ex <= X0 || cx - ex >= X1 || cy + ey <= Y0 || cy - ey >= Y1) return false;
  const rcx = (X0 + X1) / 2 - cx, rcy = (Y0 + Y1) / 2 - cy, rhw = (X1 - X0) / 2, rhh = (Y1 - Y0) / 2;
  for (const [ux, uy, h] of [[cos, sin, hw], [-sin, cos, hh]] as const) if (Math.abs(rcx * ux + rcy * uy) >= h + rhw * Math.abs(ux) + rhh * Math.abs(uy)) return false;
  return true;
}

/** JPEG's limit on either side as Skia's encoder reports it: 65500 px encodes, 65501 fails ("Get jpeg data from surface failed"); pinned in tests/codecs.ts. PNG has no limit that can be reached. */
export const JPEG_MAX_SIDE = 65500;

/** Refuse, before anything is drawn, a JPEG whose side the encoder cannot write. `size(tileW)` is the image's [width, height] at that tile width;
 *  `advice` lists what helps for the side that overflows, and the hint adds the largest tile_width that fits. */
export function refuseJpegSize(what: string, tileW: number, size: (tileW: number) => [number, number], advice: { width: string[]; height: string[] }) {
  const [w, h] = size(tileW);
  if (w <= JPEG_MAX_SIDE && h <= JPEG_MAX_SIDE) return;
  let fit = tileW - 1;
  while (fit >= 1 && size(fit).some((x) => x > JPEG_MAX_SIDE)) fit--;
  const hint = [...(w > JPEG_MAX_SIDE ? advice.width : advice.height), ...(fit >= 1 ? [`a tile_width of ${fit} or below`] : [])].join(", or ");
  throw new EditError(`${what} would be ${w}x${h} px; a JPEG holds at most ${JPEG_MAX_SIDE} on a side`, "bad_value", hint ? `use ${hint}` : undefined);
}

/** Encoded still: JPEG (fast, ~6x smaller - best for agents) unless a .png path/format is asked for. webp keeps alpha: lossy at 90, or lossless (quality 100 makes the encoder write VP8L). */
export const encodeStill = (cv: Canvas, fmt: string) =>
  fmt === "png" ? cv.encodeSync("png") : fmt === "webp" ? cv.encodeSync("webp", 90) : fmt === "webp_lossless" ? cv.encodeSync("webp", 100) : cv.encodeSync("jpeg", 88);

/** One encoded frame at t (with 9:16 safe-area guides if asked) and the size it was drawn at. */
export async function renderFrame(tl: Timeline, t: number, scale: number, fmt: string, guides = false, signal?: AbortSignal) {
  const r = new Renderer(tl, scale);
  try { return { data: encodeStill(await r.frame(t, guides, signal), fmt), width: r.W, height: r.H }; } finally { await r.close(); }
}

/** A region is enlarged by a whole number toward this long side, at most MAX_ZOOM times. */
const ZOOM_SIDE = 1024, MAX_ZOOM = 8;

/** The part [x, y, w, h] (whole canvas px) of the full-scale frame at t, enlarged by nearest neighbour: each frame pixel becomes a zoom x zoom block, so none is invented. */
export async function renderRegion(tl: Timeline, t: number, [x, y, w, h]: [number, number, number, number], fmt: string, guides = false, signal?: AbortSignal) {
  const r = new Renderer(tl, 1);
  try {
    const full = await r.frame(t, guides, signal);
    // an odd canvas side draws one px larger (frameSize), each side on its own, so each axis maps canvas px by its own frame size
    const kx = r.W / r.W0, ky = r.H / r.H0, x0 = Math.round(x * kx), y0 = Math.round(y * ky), sw = Math.round((x + w) * kx) - x0, sh = Math.round((y + h) * ky) - y0;
    const zoom = Math.max(1, Math.min(MAX_ZOOM, Math.floor(ZOOM_SIDE / Math.max(sw, sh))));
    const out = createCanvas(sw * zoom, sh * zoom), ctx = out.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(full, x0, y0, sw, sh, 0, 0, out.width, out.height);
    return { data: encodeStill(out, fmt), width: out.width, height: out.height, zoom };
  } finally { await r.close(); }
}

function labelTile(ctx: SKRSContext2D, t: number) {
  const label = `${t.toFixed(2)}s`;
  ctx.font = "600 14px Menlo, Consolas, monospace";
  ctx.fillStyle = "rgba(0,0,0,0.75)"; ctx.fillRect(0, 0, ctx.measureText(label).width + 12, 22);
  ctx.fillStyle = "#fff"; ctx.fillText(label, 6, 16);
}

/** Plan at the scale that draws the frames, before any sheet assembly or draft downsampling. */
export async function planSheet(tl: Timeline, tileW: number, limit: number, samples?: number[], range?: { start: number; end: number; frames: number; scale?: number }, signal?: AbortSignal) {
  const r = new Renderer(tl, range?.scale ?? tileScale(tl, tileW));
  try { return await sheetCoverage(r, limit, samples, range, signal); }
  finally { await r.close(); }
}

/** One time-labelled tile per time (same order as `times`). An abort of `signal` ends it at the next tile. */
export async function renderTiles(tl: Timeline, times: number[], tileW = 360, guides = false, signal?: AbortSignal): Promise<Canvas[]> {
  // tiles are far apart (every one is a seek), so a few renderers work on interleaved tiles concurrently:
  // FFmpeg decodes overlap while Skia composites
  const order = times.map((_, i) => i).sort((a, b) => times[a] - times[b]);
  const R = Math.max(1, Math.min(4, Math.ceil(order.length / 2)));
  const rs = Array.from({ length: R }, () => new Renderer(structuredClone(tl), tileScale(tl, tileW)));
  const tiles: Canvas[] = new Array(times.length);
  try {
    let failed = false; // the first failure stops the other renderers at their next tile; all have stopped before they are closed
    const done = await Promise.allSettled(rs.map(async (rr, j) => {
      try {
        for (let i = j; i < order.length && !failed; i += R) {
          await turn(signal); // tiles that decode nothing never give the loop a turn by themselves
          const t = times[order[i]];
          const cv = await rr.frame(t, guides);
          const tile = createCanvas(rr.W, rr.H);
          const tc = tile.getContext("2d");
          tc.drawImage(cv, 0, 0);
          labelTile(tc, t);
          tiles[order[i]] = tile;
        }
      } catch (e) { failed = true; throw e; }
    }));
    const bad = done.find((r) => r.status === "rejected");
    if (bad) throw (bad as PromiseRejectedResult).reason;
  } finally { await Promise.all(rs.map((rr) => rr.close())); }
  if (!tiles.length) throw new EditError("no frames", "empty");
  return tiles;
}

export async function contactSheet(tl: Timeline, times: number[], cols = 4, tileW = 360, guides = false, fmt = "jpeg", signal?: AbortSignal): Promise<Buffer> {
  const gap = 4, n = times.length;
  cols = Math.max(1, Math.min(cols, n));
  const rows = Math.ceil(n / cols);
  if (fmt === "jpeg") refuseJpegSize("the sheet", tileW, (w) => { const t = tileSize(tl, w); return [cols * t.W + (cols - 1) * gap, rows * t.H + (rows - 1) * gap]; }, { width: ["fewer cols", "fewer frames", "a .png output"], height: ["more cols", "fewer frames", "a .png output"] });
  const tiles = await renderTiles(tl, times, tileW, guides, signal);
  await turn(signal);
  return assembleSheet(tiles, cols, fmt);
}

/** Sample the committed draft in one decode, not eight new timeline composites. */
export async function draftSheet(tl: Timeline, out: string, times: number[], start: number, frames: number, fps: number, signal?: AbortSignal) {
  const indices = times.map((t) => sheetFrameIndex(t, start, frames, fps));
  const unique = [...new Set(indices)], { W, H } = tileSize(tl, 300), bytes = W * H * 4;
  const pick = unique.map((i) => `eq(n,${i})`).join("+");
  const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...inp(out), ...VIDEO_MAP, "-an",
    "-vf", `select='${pick}',scale=${W}:${H}`, "-frames:v", String(unique.length), "-fps_mode", "passthrough",
    "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"], { signal, binary: true, maxBuffer: bytes * unique.length + (1 << 20) });
  if (r.status !== 0 || r.stdout.length !== bytes * unique.length) throw new EditError("could not read contact sheet frames from the draft", "decode_failed");
  const tiles = indices.map((i) => {
    const k = unique.indexOf(i), tile = toCanvas(r.stdout.subarray(k * bytes, (k + 1) * bytes), W, H);
    labelTile(tile.getContext("2d"), start + i / fps);
    return tile;
  });
  return assembleSheet(tiles, 4, "jpeg");
}

function assembleSheet(tiles: Canvas[], cols: number, fmt: string) {
  const gap = 4, rows = Math.ceil(tiles.length / cols);
  const { width: tw, height: th } = tiles[0];
  const sheet = createCanvas(cols * tw + (cols - 1) * gap, rows * th + (rows - 1) * gap);
  const sc = sheet.getContext("2d");
  sc.fillStyle = "#1e1e1e"; sc.fillRect(0, 0, sheet.width, sheet.height);
  tiles.forEach((tile, i) => sc.drawImage(tile, (i % cols) * (tw + gap), Math.floor(i / cols) * (th + gap)));
  return fmt === "png" ? sheet.encode("png") : sheet.encode("jpeg", 88); // off the loop: a large .png takes hundreds of ms
}
