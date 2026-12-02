// Lazy access to the Skia binding: loading it costs ~110 ms, and most edit commands never draw anything.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type * as Canvas from "@napi-rs/canvas";
import { EditError } from "./parse.ts";

let mod: typeof Canvas | null = null;
const pendingFontDirs: string[] = [];

export const canvasLoaded = () => mod !== null;
export function setCanvas(m: typeof Canvas) {
  if (mod) return;
  mod = m;
  for (const d of pendingFontDirs.splice(0)) m.GlobalFonts.loadFontsFromDir(d);
}
export function C(): typeof Canvas {
  if (!mod) throw new Error("internal: Skia not loaded (call loadCanvas first)");
  return mod;
}
// The compiled Windows binary cannot carry the ICU data Skia lays out text with: the build ships it beside the exe, and without it the first text
// aborts the process (exit 3, no JSON)
const here = import.meta.url;
function checkIcu() {
  if (process.platform !== "win32" || !(here.includes("$bunfs") || here.includes("~BUN"))) return;
  const dir = dirname(process.execPath);
  if (!existsSync(join(dir, "icudtl.dat"))) throw new EditError(`icudtl.dat is missing beside ${process.execPath}: Skia needs it to lay out text`, "missing_dependency",
    `put the icudtl.dat that came with agentcut.exe in ${dir}, beside it`);
}
export async function loadCanvas() {
  if (!mod) { checkIcu(); setCanvas(await import("@napi-rs/canvas")); }
  return mod!;
}
export function queueFontDir(d: string) { if (mod) mod.GlobalFonts.loadFontsFromDir(d); else pendingFontDirs.push(d); }
