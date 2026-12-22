// Files a reader holds for reads still to come: a background-removal matte, a source proxy or an HDR source's LUT that every seek opens again (a proxy
// build and a moment scan hold their LUT too), the mattes and stems of a running render, a Play file the page reads by
// ranges. Cache cleanup (cache.ts prune and the previews cap, the proxy cap) leaves a held file, whichever AgentCut process holds it: each process lists its
// held files in <user cache>/held/<pid>.json, written when a file is first held or last released (never per read). The list of a process that is gone is
// ignored and removed. Paths are kept as their real paths, so two processes that name a project through different links agree.
import { readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { alive } from "./reaper.ts";
import { writeFile } from "./safe-write.ts";
import { userCache } from "./user-cache.ts";

const held = new Map<string, { real: string; n: number }>(); // as the reader named it -> its real path and how many reads hold it
const dir = () => join(userCache(), "held");
const mine = () => join(dir(), `${process.pid}.json`);
let exitHook = false;

function publish() {
  try {
    const reals = [...new Set([...held.values()].map((h) => h.real))];
    if (reals.length) {
      writeFile(mine(), JSON.stringify(reals), userCache());
      if (!exitHook) { exitHook = true; process.once("exit", () => { try { rmSync(mine(), { force: true }); } catch { /* the next reader removes it: the pid is gone */ } }); }
    } else rmSync(mine(), { force: true });
  } catch { /* a user cache that cannot be written: the files stay protected from this process's own cleanup only */ }
}

/** A reader holds `file` until releaseFile(file) (once per holdFile). */
export function holdFile(file: string) {
  const h = held.get(file);
  if (h) { h.n++; return; }
  let real = file;
  try { real = realpathSync(file); }
  catch { try { real = join(realpathSync(dirname(file)), basename(file)); } catch { /* no folder either: held by its name */ } } // not there (yet): where it will be
  held.set(file, { real, n: 1 });
  publish();
}

export function releaseFile(file: string) {
  const h = held.get(file);
  if (!h) return;
  if (--h.n > 0) return;
  held.delete(file);
  publish();
}

/** The real paths every live AgentCut process holds now, this one's included (a list being replaced reads as the old one: lists are written atomically). */
export function heldFiles(): Set<string> {
  const out = new Set([...held.values()].map((h) => h.real));
  let names: string[];
  try { names = readdirSync(dir()); } catch { return out; }
  for (const n of names) {
    const m = /^(\d+)\.json$/.exec(n);
    if (!m || Number(m[1]) === process.pid) continue;
    const f = join(dir(), n);
    if (!alive(Number(m[1]))) { try { rmSync(f, { force: true }); } catch { /* another reader removed it */ } continue; }
    try { for (const x of JSON.parse(readFileSync(f, "utf8"))) if (typeof x === "string") out.add(x); } catch { /* removed meanwhile: it holds nothing */ }
  }
  return out;
}
