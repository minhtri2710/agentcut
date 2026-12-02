// The models the real vision rows of tests/vision.ts (AGENTCUT_TEST_VISION=1) load. `bun scripts/test-models.ts <root>` fetches each one
// missing from <root>/models or differing from its pin (as <name>/<name>.onnx, size and sha256 checked by downloadModel);
// AGENTCUT_TEST_VISION_MODELS=<root>/models then gives the suite those models without a download.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { MATTE_PINS, type ModelPin } from "../src/model.ts";
import { FACE_MODEL, STEM_MODELS } from "../src/vision.ts";

/** u2net_human_seg is loaded only by the AGENTCUT_TEST_VISION_PERSON row */
export const TEST_MODELS: ModelPin[] = [FACE_MODEL, MATTE_PINS.u2netp, MATTE_PINS.rvm_mobilenetv3, MATTE_PINS.u2net_human_seg, ...STEM_MODELS];

/** "<name>: missing" or "<name>: sha256 differs" for each of `models` that `dir` (laid out <name>/<name>.onnx) does not hold as pinned */
export const modelProblems = (dir: string, models: ModelPin[]) => models.flatMap((m) => {
  const f = join(dir, m.name, `${m.name}.onnx`);
  if (!existsSync(f)) return [`${m.name}: missing`];
  return createHash("sha256").update(readFileSync(f)).digest("hex") === m.sha256 ? [] : [`${m.name}: sha256 differs`];
});

if (import.meta.main) {
  if (!process.argv[2]) { console.error("usage: bun scripts/test-models.ts <root>  (the models go to <root>/models)"); process.exit(2); }
  const root = resolve(process.argv[2]), dir = join(root, "models");
  process.env.AGENTCUT_CACHE = root; // downloadModel writes to <AGENTCUT_CACHE>/models/<name>/<name>.onnx
  const { downloadModel } = await import("../src/vision.ts");
  for (const m of TEST_MODELS) {
    const bad = modelProblems(dir, [m])[0];
    if (!bad) { console.log(`${m.name}: ok`); continue; }
    rmSync(join(dir, m.name, `${m.name}.onnx`), { force: true });
    await downloadModel(m);
    console.log(`${m.name}: fetched (was ${bad.split(": ")[1]})`);
  }
  console.log(`AGENTCUT_TEST_VISION_MODELS=${dir}`);
}
