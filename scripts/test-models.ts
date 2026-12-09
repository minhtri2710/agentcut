// The models the real vision rows of tests/vision.ts (AGENTCUT_TEST_VISION=1) load. `bun scripts/test-models.ts <root>` fetches each one
// missing from <root>/models or differing from its pin (as <name>/<name>.onnx, size and sha256 checked by downloadModel);
// AGENTCUT_TEST_VISION_MODELS=<root>/models then gives the suite those models without a download.
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MATTE_PINS, type ModelPin } from "../src/model.ts";
import { downloadModel, FACE_MODEL, STEM_MODELS } from "../src/vision.ts";

/** u2net_human_seg is loaded only by the AGENTCUT_TEST_VISION_PERSON row */
export const TEST_MODELS: ModelPin[] = [FACE_MODEL, MATTE_PINS.u2netp, MATTE_PINS.rvm_mobilenetv3, MATTE_PINS.u2net_human_seg, ...STEM_MODELS];

/** "<name>: missing", "<name>: not a regular file", "<name>: sha256 differs" or "<name>: unreadable (<code>)" for each of `models` that `dir`
 *  (laid out <name>/<name>.onnx) does not hold as pinned. A link is refused like the app refuses it (modelCached), so the suite would not load it */
export const modelProblems = (dir: string, models: ModelPin[]) => models.flatMap((m) => {
  try {
    const f = join(dir, m.name, `${m.name}.onnx`), st = lstatSync(f, { throwIfNoEntry: false });
    if (!st) return [`${m.name}: missing`];
    if (!st.isFile()) return [`${m.name}: not a regular file`];
    return createHash("sha256").update(readFileSync(f)).digest("hex") === m.sha256 ? [] : [`${m.name}: sha256 differs`];
  } catch (e: any) { return [`${m.name}: unreadable (${e?.code ?? e})`]; }
});

/** copies each of `models` from `dir` (laid out <name>/<name>.onnx) to <root>/models: the model file only, into folders made here, so the copies
 *  never take the source's modes (a copy of a read-only test env stays read-only, and the suite's tmp dir holding it cannot be removed) */
export function copyModels(dir: string, models: ModelPin[], root: string) {
  for (const m of models) {
    mkdirSync(join(root, "models", m.name), { recursive: true });
    copyFileSync(join(dir, m.name, `${m.name}.onnx`), join(root, "models", m.name, `${m.name}.onnx`));
  }
}

/** fetch each of `models` that <root>/models does not hold as pinned; AGENTCUT_CACHE must be `root` (downloadModel writes to
 *  <AGENTCUT_CACHE>/models/<name>/<name>.onnx). A model is replaced only by a verified download (renamed over it), so a failed one keeps the old file;
 *  a directory at any model's file path cannot be replaced, so it is refused before any download */
export async function fillModels(root: string, models: ModelPin[]) {
  const lines: string[] = [], file = (m: ModelPin) => join(root, "models", m.name, `${m.name}.onnx`);
  for (const m of models) if (lstatSync(file(m), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${file(m)} is a directory, where the model file goes: remove it, then run this again`);
  for (const m of models) {
    const bad = modelProblems(join(root, "models"), [m])[0];
    if (bad) await downloadModel(m);
    lines.push(bad ? `${m.name}: fetched (was ${bad.slice(m.name.length + 2)})` : `${m.name}: ok`);
  }
  return lines;
}

if (import.meta.main) {
  if (!process.argv[2]) { console.error("usage: bun scripts/test-models.ts <root>  (the models go to <root>/models)"); process.exit(2); }
  const root = resolve(process.argv[2]);
  process.env.AGENTCUT_CACHE = root;
  for (const l of await fillModels(root, TEST_MODELS)) console.log(l);
  console.log(`AGENTCUT_TEST_VISION_MODELS=${join(root, "models")}`);
}
