// Diagnostic only (never merged): which @napi-rs/canvas call aborts in a Bun-compiled Windows binary. `probe <step>` runs one step;
// `probe` alone runs each step in a fresh copy of itself and prints its exit code, so one crash does not hide the others.
import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";

const say = (s: string) => writeSync(1, s + "\n");
const steps: Record<string, (m: typeof import("@napi-rs/canvas")) => unknown> = {
  import: () => 0,
  createCanvas: (m) => m.createCanvas(16, 16),
  getContext: (m) => m.createCanvas(16, 16).getContext("2d").fillRect(0, 0, 4, 4),
  encodePng: (m) => { const c = m.createCanvas(16, 16); c.getContext("2d").fillRect(0, 0, 4, 4); return c.toBuffer("image/png").length; },
  families: (m) => m.GlobalFonts.families.length,
  loadFontsFromDir: (m) => m.GlobalFonts.loadFontsFromDir(process.cwd()),
  path2d: (m) => new m.Path2D(),
  fillText: (m) => { const x = m.createCanvas(64, 16).getContext("2d"); x.font = "12px sans-serif"; x.fillText("ệx", 0, 12); return x.measureText("ệx").width; },
  image: (m) => { const c = m.createCanvas(4, 4); const i = new m.Image(); i.src = c.toBuffer("image/png"); return i.width; },
  imageData: (m) => new m.ImageData(4, 4),
};
const step = process.argv[2];
if (step) {
  say(`start ${step}`);
  const m = await import("@napi-rs/canvas");
  say(`ok ${step} ${String(steps[step](m)).slice(0, 40)}`);
} else {
  const self = process.argv[1]?.endsWith(".ts") ? [process.execPath, process.argv[1]] : [process.execPath];
  for (const s of Object.keys(steps)) {
    const r = spawnSync(self[0], [...self.slice(1), s], { encoding: "utf8" });
    say(`${s}: status=${r.status} signal=${r.signal} out=${JSON.stringify(r.stdout.trim())} err=${JSON.stringify(r.stderr.split("\n").slice(0, 3).join(" | "))}`);
  }
}
