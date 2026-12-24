// The renderer the profile scripts time: what a render of <project> to ext draws, in one process (worker segments and ranges are not taken).
import { drawable } from "../src/api.ts";
import { withHashes } from "../src/file-hash.ts";
import { outputDraw } from "../src/encode.ts";
import { Project } from "../src/project.ts";
import { Renderer } from "../src/render.ts";

export async function profileRenderer(dir: string, ext = ".mp4", scale?: number): Promise<{ r: Renderer; fps: number }> {
  const p = new Project(dir);
  const tl = p.load();
  p.requireValid(tl);
  const out = outputDraw(await withHashes(() => drawable(p, tl)), ext, scale === undefined ? {} : { scale });
  return { r: new Renderer(out.tl, out.scale), fps: out.fps };
}
