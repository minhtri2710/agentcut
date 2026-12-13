// The renderer the profile scripts time: what a render of <project> to ext draws, in one process (worker segments and ranges are not taken).
import { drawable } from "../src/api.ts";
import { outputDraw } from "../src/encode.ts";
import { Project } from "../src/project.ts";
import { Renderer } from "../src/render.ts";

export function profileRenderer(dir: string, ext = ".mp4", scale?: number): Renderer {
  const p = new Project(dir);
  const tl = p.load();
  p.requireValid(tl);
  const out = outputDraw(drawable(p, tl), ext, scale === undefined ? {} : { scale });
  return new Renderer(out.tl, out.scale);
}
