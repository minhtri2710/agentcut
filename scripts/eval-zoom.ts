// What suggest_zooms finds in the synthetic recordings of zoom-recordings.ts: found, missed and false per kind.
//   bun --no-install scripts/eval-zoom.ts dev|held [--out DIR]
// dev (seeds 1-6) is what the detector was tuned on; held (seeds 101-110) was set aside before tuning.
// A label is found when a suggestion starts by 0.5 s after it, is still there at its start, shows at least 80% of its box and magnifies 1.25x or more.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../src/api.ts";
import { KINDS, type Label, record } from "./zoom-recordings.ts";

const set = process.argv[2];
if (set !== "dev" && set !== "held") throw new Error("eval-zoom.ts dev|held");
const seeds = set === "dev" ? [1, 2, 3, 4, 5, 6] : [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
const o = process.argv.indexOf("--out");
const out = o > 0 ? process.argv[o + 1] : mkdtempSync(join(tmpdir(), "agentcut-zoom-eval-"));
mkdirSync(out, { recursive: true });

const shows = (region: string[], [x, y, w, h]: Label["box"]) => {
  const [rx, ry, rw, rh] = region.map((v) => parseFloat(v) / 100);
  return (Math.max(0, Math.min(x + w, rx + rw) - Math.max(x, rx)) * Math.max(0, Math.min(y + h, ry + rh) - Math.max(y, ry))) / (w * h);
};

const total = { labels: 0, found: 0, suggestions: 0, false: 0 };
const rows: string[] = [];
for (const kind of KINDS) {
  const sum = { labels: 0, found: 0, suggestions: 0, false: 0 }, notes: string[] = [];
  for (const seed of seeds) {
    const dir = join(out, `${kind}-${seed}`), file = dir + ".mp4";
    rmSync(dir, { recursive: true, force: true });
    const rec = await record(file, kind, seed);
    api.create(dir, { preset: "youtube" });
    await api.apply(dir, [{ op: "add_clip", track: "main", id: "rec", src: file }], { revision: 0, author: "eval" });
    const { zooms } = await api.suggestZooms(dir, "rec");
    const hit = (z: (typeof zooms)[number], l: Label) => z.start <= l.t0 + 0.5 && z.end >= l.t0 && z.zoom >= 1.25 && shows(z.region, l.box) >= 0.8;
    const found = rec.labels.filter((l) => zooms.some((z) => hit(z, l))), wrong = zooms.filter((z) => !rec.labels.some((l) => hit(z, l)));
    sum.labels += rec.labels.length; sum.found += found.length; sum.suggestions += zooms.length; sum.false += wrong.length;
    for (const l of rec.labels) if (!found.includes(l)) notes.push(`seed ${seed} missed ${l.t0}s [${l.box.map((v) => v.toFixed(2))}]`);
    for (const z of wrong) notes.push(`seed ${seed} false ${z.start}-${z.end}s ${z.reason} x${z.zoom} [${z.region.map((v) => (parseFloat(v) / 100).toFixed(2))}]`);
  }
  for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += sum[k];
  rows.push(`${kind.padEnd(13)} labels ${String(sum.labels).padStart(2)}  found ${String(sum.found).padStart(2)}  missed ${String(sum.labels - sum.found).padStart(2)}  suggested ${String(sum.suggestions).padStart(2)}  false ${sum.false}`);
  console.log(rows[rows.length - 1]);
  for (const n of notes) console.log("    " + n);
}
console.log(`${set} total: ${total.labels} labels, ${total.found} found, ${total.labels - total.found} missed; ${total.suggestions} suggestions, ${total.false} false (seeds ${seeds.join(",")})`);
if (o < 0) rmSync(out, { recursive: true, force: true });
