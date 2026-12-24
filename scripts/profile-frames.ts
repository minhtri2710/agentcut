// usage: profile-frames.ts <project> [scale] [ext]; times frame() and pixels() over what a render to ext (default .mp4) draws (profile-renderer.ts)
import { profileRenderer } from "./profile-renderer.ts";
const { r, fps } = await profileRenderer(process.argv[2], process.argv[4] ?? ".mp4", Number(process.argv[3] ?? 1));
let tf = 0, tp = 0;
const n = Math.round(r.duration * fps);
const t0 = performance.now();
for (let i = 0; i < n; i++) {
  const a = performance.now(); await r.frame(i / fps); const b = performance.now(); r.pixels(); const c = performance.now();
  tf += b - a; tp += c - b;
}
const tot = performance.now() - t0;
console.log(`frames ${n}  total ${(tot / n).toFixed(1)} ms/f  frame() ${(tf / n).toFixed(1)}  pixels() ${(tp / n).toFixed(1)}  => ${(n / tot * 1000).toFixed(1)} fps`);
r.close();
