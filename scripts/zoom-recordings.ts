// Synthetic screen recordings with known answers, to measure what suggest_zooms finds. Every picture and label comes from this file and a seed:
// the labels are what the script itself draws, not a person's judgement of a real recording.
import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { spawn } from "node:child_process";

export const KINDS = ["typing", "menu", "dialog", "toggle", "scroll", "page", "spinner", "clock", "video", "wander", "nothing", "typing_clock", "menu_video", "typing_menu"] as const;
export type Kind = (typeof KINDS)[number];
/** something worth a zoom: seconds, and [x, y, w, h] in fractions of the frame */
export interface Label { t0: number; t1: number; box: [number, number, number, number] }
export interface Recording { kind: Kind; seed: number; width: number; height: number; seconds: number; labels: Label[] }

export const FPS = 10;

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Draw = (g: SKRSContext2D, t: number) => void;
const WORDS = "report invoice draft budget export review meeting notes release plan update summary client project design sprint".split(" ");

/** draw the recording of one kind and seed into an H.264 file */
export async function record(path: string, kind: Kind, seed: number, size?: [number, number]): Promise<Recording> {
  const r = random(seed * 100 + KINDS.indexOf(kind)), pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)], between = (a: number, b: number) => a + r() * (b - a);
  const [W, H] = size ?? pick<[number, number]>([[1280, 720], [1920, 1080], [1440, 900]]);
  const u = H / 720, dark = r() < 0.4, seconds = 14;
  const bg = dark ? "#1e1f24" : "#f5f6f8", panel = dark ? "#2a2c33" : "#ffffff", ink = dark ? "#e8e8ea" : "#22242a", soft = dark ? "#8a8d96" : "#70747e", accent = pick(["#3a7afe", "#12a150", "#c2410c", "#7c3aed"]);
  const sentence = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
  const lines = Array.from({ length: 60 }, () => sentence(3 + Math.floor(r() * 6)));
  const side = Array.from({ length: 9 }, () => pick(WORDS));
  const text = (g: SKRSContext2D, s: string, x: number, y: number, px: number, colour = ink) => { g.fillStyle = colour; g.font = `${Math.round(px * u)}px sans-serif`; g.fillText(s, x, y); };
  const box = (g: SKRSContext2D, x: number, y: number, w: number, h: number, fill: string, stroke?: string) => { g.fillStyle = fill; g.fillRect(x, y, w, h); if (stroke) { g.strokeStyle = stroke; g.lineWidth = 1.5 * u; g.strokeRect(x, y, w, h); } };
  const labels: Label[] = [], under: Draw[] = [], over: Draw[] = [];
  const label = (t0: number, t1: number, x: number, y: number, w: number, h: number) => labels.push({ t0: +t0.toFixed(2), t1: +t1.toFixed(2), box: [x / W, y / H, w / W, h / H] });
  // the pointer: where it is at each time, moved along between these
  const path2: [number, number, number][] = [[0, between(0.3, 0.7) * W, between(0.3, 0.7) * H]];
  const goTo = (t: number, x: number, y: number) => { const last = path2[path2.length - 1]; path2.push([Math.max(last[0], t - 0.8), last[1], last[2]], [t, x, y]); };

  let scroll = (_t: number) => 0, pageAt = Infinity;
  const shell: Draw = (g, t) => {
    box(g, 0, 0, W, H, bg);
    box(g, 0, 0, W, 40 * u, panel); text(g, "Workspace — " + side[0], 16 * u, 26 * u, 16);
    box(g, 0, 40 * u, 200 * u, H - 40 * u, panel);
    side.forEach((s, i) => text(g, s, 20 * u, (84 + i * 36) * u, 15, soft));
    const off = scroll(t), other = t >= pageAt ? 30 : 0;
    g.save(); g.beginPath(); g.rect(200 * u, 40 * u, W - 200 * u, H - 40 * u); g.clip();
    for (let i = 0; i < 26; i++) {
      const y = (90 + i * 34) * u - off;
      if (y > 40 * u && y < H + 20 * u) text(g, lines[(i + other) % lines.length], 240 * u, y, 14, soft);
    }
    if (t >= pageAt) { box(g, W * 0.45, H * 0.15, W * 0.45, H * 0.55, accent); text(g, "Page two", W * 0.5, H * 0.4, 40, "#fff"); }
    g.restore();
  };

  const typing = (from: number) => {
    const w = between(300, 420) * u, x = between(W * 0.4, W - w - 40 * u), y = between(H * 0.2, H * 0.75), h = 40 * u;
    const what = sentence(4), rate = between(8, 13), dur = what.length / rate;
    goTo(from - 0.6, x + 20 * u, y + h / 2);
    under.push((g, t) => {
      box(g, x, y, w, h, panel, soft);
      const n = Math.max(0, Math.min(what.length, Math.floor((t - from) * rate)));
      const shown = what.slice(0, n);
      g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip();
      text(g, shown, x + 12 * u, y + 26 * u, 17);
      if (t >= from - 0.5 && t < from + dur + 2 && Math.floor(t * 2) % 2 === 0) box(g, x + 13 * u + g.measureText(shown).width, y + 10 * u, 2 * u, 20 * u, ink);
      g.restore();
    });
    under.push((g) => { g.font = `${Math.round(17 * u)}px sans-serif`; });
    const c = createCanvas(8, 8).getContext("2d"); c.font = `${Math.round(17 * u)}px sans-serif`;
    label(from, from + dur, x, y, Math.min(w, c.measureText(what).width + 24 * u), h);
  };
  const menu = (from: number) => {
    const bx = between(W * 0.3, W * 0.7), by = between(H * 0.08, H * 0.3), mw = 220 * u, items = 5 + Math.floor(r() * 3), mh = items * 32 * u + 16 * u, close = from + between(2.2, 3);
    const names = Array.from({ length: items }, () => sentence(2));
    goTo(from - 0.1, bx + 50 * u, by + 16 * u);
    under.push((g) => { box(g, bx, by, 110 * u, 32 * u, accent); text(g, "Actions", bx + 20 * u, by + 21 * u, 15, "#fff"); });
    over.push((g, t) => {
      if (t < from || t >= close) return;
      box(g, bx, by + 36 * u, mw, mh, panel, soft);
      names.forEach((s, i) => text(g, s, bx + 16 * u, by + 36 * u + (30 + i * 32) * u, 15));
    });
    label(from, from + 0.4, bx, by + 36 * u, mw, mh);
  };
  const dialog = (from: number) => {
    const w = between(360, 440) * u, h = between(160, 220) * u, x = between(W * 0.3, W - w - 40 * u), y = between(H * 0.2, H * 0.6), bx = between(W * 0.25, W * 0.8), by = between(H * 0.8, H * 0.9);
    goTo(from - 0.1, bx + 40 * u, by + 16 * u);
    under.push((g) => { box(g, bx, by, 100 * u, 32 * u, accent); text(g, "Delete", bx + 24 * u, by + 21 * u, 15, "#fff"); });
    over.push((g, t) => {
      if (t < from) return;
      box(g, x + 6 * u, y + 8 * u, w, h, "rgba(0,0,0,0.25)");
      box(g, x, y, w, h, panel, soft);
      text(g, "Delete this " + side[1] + "?", x + 24 * u, y + 40 * u, 20);
      text(g, lines[3], x + 24 * u, y + 76 * u, 14, soft);
      box(g, x + w - 130 * u, y + h - 52 * u, 106 * u, 34 * u, accent); text(g, "Confirm", x + w - 108 * u, y + h - 30 * u, 15, "#fff");
    });
    label(from, from + 0.4, x, y, w, h);
  };
  const toggle = (from: number) => {
    const x = between(W * 0.35, W * 0.75), y = between(H * 0.15, H * 0.8), w = 260 * u, h = 44 * u;
    goTo(from - 0.1, x + w - 40 * u, y + h / 2);
    under.push((g, t) => {
      const on = t >= from;
      box(g, x, y, w, h, panel, soft); text(g, "Notifications " + (on ? "on" : "off"), x + 14 * u, y + 28 * u, 16);
      box(g, x + w - 66 * u, y + 10 * u, 52 * u, 24 * u, on ? accent : soft); box(g, x + w - (on ? 38 : 64) * u, y + 12 * u, 22 * u, 20 * u, "#fff");
    });
    label(from, from + 0.4, x, y, w, h);
  };
  const spinner = () => {
    const x = between(W * 0.35, W * 0.8), y = between(H * 0.25, H * 0.75), rad = between(22, 34) * u;
    under.push((g, t) => { g.strokeStyle = accent; g.lineWidth = 6 * u; g.beginPath(); g.arc(x, y, rad, t * 6, t * 6 + 4); g.stroke(); });
  };
  const clock = () => {
    const big = r() < 0.5, x = big ? between(W * 0.4, W * 0.7) : W - 130 * u, y = big ? between(H * 0.2, H * 0.6) : 27 * u, start = Math.floor(between(0, 3000));
    under.push((g, t) => { const s = start + Math.floor(t); text(g, `${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`, x, y, big ? 44 : 16); });
  };
  const video = () => {
    const w = between(320, 460) * u, h = w * 0.56, x = between(W * 0.3, W - w - 20 * u), y = between(H * 0.1, H - h - 20 * u), colours = [accent, "#d33", "#2a9", "#fb3"];
    under.push((g, t) => {
      g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip();
      box(g, x, y, w, h, "#111");
      for (let i = 0; i < 4; i++) { g.fillStyle = colours[i]; g.beginPath(); g.arc(x + w * (0.5 + 0.42 * Math.sin(t * (1.1 + i * 0.4) + i)), y + h * (0.5 + 0.4 * Math.cos(t * (0.9 + i * 0.5))), h * 0.18, 0, 7); g.fill(); }
      g.restore();
    });
  };

  const at = between(2.5, 4);
  switch (kind) {
    case "typing": typing(at); break;
    case "menu": menu(at); break;
    case "dialog": dialog(at); break;
    case "toggle": toggle(at); break;
    case "scroll": scroll = (t) => Math.max(0, Math.min(t - at, 4)) * 110 * u + Math.max(0, Math.min(t - at - 6, 2)) * -150 * u; break;
    case "page": pageAt = at + 2; goTo(pageAt - 0.1, 20 * u, 120 * u); break;
    case "spinner": spinner(); break;
    case "clock": clock(); break;
    case "video": video(); break;
    case "wander": for (let t = 1.5; t < seconds; t += between(1, 2)) goTo(t, between(0.05, 0.95) * W, between(0.1, 0.95) * H); break;
    case "nothing": break;
    case "typing_clock": clock(); typing(at); break;
    case "menu_video": video(); menu(at + 1); break;
    case "typing_menu": typing(at); menu(at + 6.5); break;
    default: kind satisfies never;
  }

  const pointer: Draw = (g, t) => {
    let i = 0;
    while (i + 1 < path2.length && path2[i + 1][0] <= t) i++;
    const [t0, x0, y0] = path2[i], [t1, x1, y1] = path2[i + 1] ?? path2[i], k = t1 > t0 ? Math.min(1, (t - t0) / (t1 - t0)) : 1, x = x0 + (x1 - x0) * k, y = y0 + (y1 - y0) * k;
    g.fillStyle = "#000"; g.strokeStyle = "#fff"; g.lineWidth = 1.5 * u; g.beginPath();
    g.moveTo(x, y); g.lineTo(x, y + 18 * u); g.lineTo(x + 5 * u, y + 14 * u); g.lineTo(x + 9 * u, y + 21 * u); g.lineTo(x + 12 * u, y + 19 * u); g.lineTo(x + 8 * u, y + 12 * u); g.lineTo(x + 13 * u, y + 12 * u); g.closePath(); g.fill(); g.stroke();
  };

  const cv = createCanvas(W, H), g = cv.getContext("2d");
  const enc = spawn("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "pipe:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", path], { stdio: ["pipe", "ignore", "inherit"] });
  const done = new Promise<void>((ok, fail) => { enc.on("error", fail); enc.on("close", (code) => (code === 0 ? ok() : fail(new Error("ffmpeg exit " + code)))); });
  for (let k = 0; k < seconds * FPS; k++) {
    const t = k / FPS;
    shell(g, t);
    for (const d of under) d(g, t);
    for (const d of over) d(g, t);
    pointer(g, t);
    const data = g.getImageData(0, 0, W, H).data;
    if (!enc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))) await new Promise((ok) => enc.stdin.once("drain", ok));
  }
  enc.stdin.end();
  await done;
  return { kind, seed, width: W, height: H, seconds, labels };
}
