// Screening a written picture for flashing (WCAG 2.3.1), fed a small rgb24 grid one frame at a time, in constant memory. No ffmpeg here (analyze.ts
// decodes the grid).
// A change: a cell's relative luminance (linear light) moves 0.10 or more from its last extreme with the darker side under 0.80; for red, max(0,R-G-B)*320
// moves more than 20 with a saturated red (R/(R+G+B) >= 0.80) on either side. A window a third of the frame wide and high changes when the cells that
// changed one way together outnumber those that changed the other way by a quarter of the window: its light went that way. Moving detail (camera
// motion, a passing hand) brightens about as much as it darkens, so it cancels; so does a pattern that only swaps its light and dark parts, which this
// screen therefore misses. A flash is a pair of opposing changes of one window: n changes inside less than a second are floor(n/2) flashes,
// so more than three flashes is 8 changes with the 8th under one second after the 1st (a pair half inside a second is not counted in it).

/** a stretch of the picture that flashes over the limit: seconds, the most flashes in any one second of it, and whether saturated red ones are among them */
export interface FlashSpan { start: number; end: number; peak: number; red: boolean }

const LIMIT = 3, AREA = 0.25, STEP = 0.1, DARK = 0.8, RED_STEP = 20, SATURATED = 0.8;
/** seconds within which the cells of one change count as changing together (a soft edge reaches them a few frames apart) */
const TOGETHER = 0.1;
const LINEAR = Float64Array.from({ length: 256 }, (_, v) => (v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));

/** Cuts a byte stream into frames of `size` bytes, however it was split; `each` must not keep the buffer. */
export function frameSplitter(size: number, each: (frame: Buffer) => void) {
  const frame = Buffer.alloc(size);
  let n = 0;
  return (chunk: Buffer) => {
    for (let o = 0; o < chunk.length;) {
      const k = chunk.copy(frame, n, o, o + size - n);
      n += k; o += k;
      if (n === size) { each(frame); n = 0; }
    }
  };
}

/** Per cell: which way it last changed (1 up, -1 down, 0 not yet), at which frame, and the extreme it has reached since. */
function cells(n: number) {
  return { dir: new Int8Array(n), at: new Int32Array(n), lo: new Float64Array(n), hi: new Float64Array(n), loRed: new Uint8Array(n), hiRed: new Uint8Array(n) };
}

/** Follow cell i to value v at frame k. `allowed(dark, red)` says whether a move of more than `step` with that darker side is a change. */
function follow(c: ReturnType<typeof cells>, i: number, k: number, v: number, red: number, step: number, allowed: (dark: number, red: number) => boolean) {
  const d = c.dir[i];
  if (k === 0) { c.lo[i] = c.hi[i] = v; c.loRed[i] = c.hiRed[i] = red; return; }
  // lo and hi are both live before the first change; after it, only the side the cell is moving towards
  if (d >= 0 && v > c.hi[i]) { c.hi[i] = v; c.hiRed[i] = red; }
  if (d <= 0 && v < c.lo[i]) { c.lo[i] = v; c.loRed[i] = red; }
  if (d <= 0 && v - c.lo[i] >= step && allowed(c.lo[i], red | c.loRed[i])) { c.dir[i] = 1; c.at[i] = k; c.hi[i] = v; c.hiRed[i] = red; }
  else if (d >= 0 && c.hi[i] - v >= step && allowed(v, red | c.hiRed[i])) { c.dir[i] = -1; c.at[i] = k; c.lo[i] = v; c.loRed[i] = red; }
}

/** The screen of a `w` x `h` grid played at `fps`: push every frame in order, then end() gives the stretches over the limit. */
export function flashScreen(w: number, h: number, fps: number) {
  const ww = Math.max(1, Math.round(w / 3)), wh = Math.max(1, Math.round(h / 3)), cols = w - ww + 1, rows = h - wh + 1;
  const need = Math.ceil(AREA * ww * wh), together = Math.floor(TOGETHER * fps), second = fps - 1e-6;
  const kinds = [false, true].map((red) => ({ red, cells: cells(w * h), windows: Array.from({ length: cols * rows }, () => ({ last: 0, at: [] as number[] })) }));
  const up = new Int32Array((w + 1) * (h + 1)), down = new Int32Array((w + 1) * (h + 1)), spans: { a: number; b: number; peak: number; red: boolean }[] = [];
  const light = (dark: number) => dark < DARK, saturated = (_: number, red: number) => red === 1;
  let k = 0;

  function mark(a: number, b: number, peak: number, red: boolean) {
    // b never goes back, so only the latest stretches can overlap this one
    while (spans.length && spans[spans.length - 1].b >= a) { const s = spans.pop()!; a = Math.min(a, s.a); peak = Math.max(peak, s.peak); red ||= s.red; }
    spans.push({ a, b, peak, red });
  }

  /** summed-area tables of the cells that changed each way just now; false when neither way has enough of them for any window */
  function recent(c: ReturnType<typeof cells>) {
    let ups = 0, downs = 0;
    for (let i = 0; i < w * h; i++) if (c.dir[i] && k - c.at[i] <= together) { if (c.dir[i] > 0) ups++; else downs++; }
    if (ups < need && downs < need) return false;
    for (let y = 0, i = 0; y < h; y++) {
      let u = 0, d = 0;
      for (let x = 0; x < w; x++, i++) {
        if (c.dir[i] && k - c.at[i] <= together) { if (c.dir[i] > 0) u++; else d++; }
        const o = (y + 1) * (w + 1) + x + 1;
        up[o] = up[o - w - 1] + u; down[o] = down[o - w - 1] + d;
      }
    }
    return true;
  }
  const inside = (t: Int32Array, x: number, y: number) => t[(y + wh) * (w + 1) + x + ww] - t[y * (w + 1) + x + ww] - t[(y + wh) * (w + 1) + x] + t[y * (w + 1) + x];

  return {
    push(rgb: Uint8Array) {
      for (let i = 0; i < w * h; i++) {
        const r = LINEAR[rgb[3 * i]], g = LINEAR[rgb[3 * i + 1]], b = LINEAR[rgb[3 * i + 2]];
        follow(kinds[0].cells, i, k, 0.2126 * r + 0.7152 * g + 0.0722 * b, 0, STEP, light);
        // RED_STEP must be passed, not only reached: the next number above it
        follow(kinds[1].cells, i, k, Math.max(0, r - g - b) * 320, r > 0 && r / (r + g + b) >= SATURATED ? 1 : 0, RED_STEP + 1e-9, saturated);
      }
      for (const kind of kinds) {
        if (!recent(kind.cells)) continue;
        for (let y = 0, j = 0; y < rows; y++) for (let x = 0; x < cols; x++, j++) {
          const net = inside(up, x, y) - inside(down, x, y);
          if (Math.abs(net) < need) continue;
          const win = kind.windows[j];
          while (win.at.length && k - win.at[0] >= second) win.at.shift();
          if (!win.at.length) win.last = 0;
          const way = Math.sign(net);
          if (way === win.last) continue;
          win.last = way; win.at.push(k);
          const flashes = win.at.length >> 1;
          if (flashes > LIMIT) mark(win.at[0], k, flashes, kind.red);
        }
      }
      k++;
    },
    end: (): FlashSpan[] => spans.map((s) => ({ start: s.a / fps, end: (s.b + 1) / fps, peak: s.peak, red: s.red })),
  };
}
