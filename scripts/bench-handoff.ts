import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const tmp = mkdtempSync(join(tmpdir(), "agentcut-handoff-bench-"));
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api: typeof import("../src/api.ts") = await import(join(root, "src", "api.ts"));
const author = "bench";
const source = join(tmp, "source"), dest = join(tmp, "dest");

async function bench(name: string, n: number, fn: () => Promise<unknown>) {
  await fn();
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const before = performance.now();
    await fn();
    ms.push(performance.now() - before);
  }
  console.log(name, ms.sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(3), "ms median", "(n=" + n + ")");
}

try {
  const edit = api.create(source, { width: 320, height: 180, fps: 30 });
  const scene = [
    { op: "add_clip", id: "a", type: "color", color: "#129448", track: "main", duration: 2 },
    { op: "add_clip", id: "b", type: "shape", shape: "circle", size: [100, 100], track: "overlay", at: 0.5, duration: 1 },
  ];
  const built = await api.apply(source, scene, { author, revision: edit.revision });
  await bench("edit add_marker (dry run)", 201, () => api.apply(source, { op: "add_marker", t: 0.5 }, { author, dryRun: true }));
  await bench("preview frame (PNG)", 31, () => api.frameImage(source, 0.8, { scale: 1, format: "png" }));
  await bench("render (60 frames, H.264)", 9, () => api.render(source, { out: join(tmp, "out.mp4"), sheet: false }));
  await bench("export (OTIO, no bake)", 61, () => api.exportTimeline(source, { out: join(tmp, "plain.otio") }));
  if (api.capabilities().ops.includes("insert_template")) {
    let run = 0;
    await bench("export (OTIO, two baked layers)", 9, () => api.exportTimeline(source, { out: join(tmp, "baked-" + run++ + ".otio"), bake: true }));
    const saved = await api.apply(source, { op: "save_template", name: "Bench", ids: ["a", "b"] }, { author, revision: built.revision });
    api.create(dest, { width: 320, height: 180, fps: 30 });
    await bench("insert template (dry run)", 201, () => api.apply(dest, { op: "insert_template", template: saved.results[0].id, index: 0 }, { author, dryRun: true }));
  }
} finally {
  await api.closeFrameCache();
  rmSync(tmp, { recursive: true, force: true });
}
