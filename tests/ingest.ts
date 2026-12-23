// Importing many files at once: a local folder's plan and import (duplicates, files already in the project, unsupported files named, no overwrite,
// one batch at the revision read, a conflict changes nothing, cancel, selection).
// Run: bun tests/ingest.ts [--keep]          (needs ffmpeg on PATH)
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli } from "./harness.ts";

const tmp = makeTmp("ingest");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const ING = await import("../src/ingest.ts");
const t0 = performance.now();
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e?.code ?? String(e));
const rev = async (P: string) => (await api.info(P, "json")).revision;

// ---------------------------------------------------------------- local folder
const src = join(tmp, "shoot"), sub = join(src, "day 2");
mkdirSync(sub, { recursive: true });
ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=1", "-pix_fmt", "yuv420p", join(src, "a.mp4"));
ff("-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", join(src, "b.png"));
ff("-f", "lavfi", "-i", "sine=frequency=440:duration=1", join(sub, "c.wav"));
writeFileSync(join(sub, "a copy.mp4"), readFileSync(join(src, "a.mp4"))); // the same bytes under another name
writeFileSync(join(src, "notes.txt"), "not media");
const fresh = join(tmp, "fresh.png");
ff("-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", fresh);
writeFileSync(join(src, ".DS_Store"), "x");
writeFileSync(join(sub, "broken.mov"), "not really a movie");
symlinkSync(sub, join(src, "linked-folder"));

const outside = join(tmp, "outside"); mkdirSync(outside);
ff("-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", join(outside, "secret.png"));
symlinkSync(join(outside, "secret.png"), join(src, "leak.png")); // a file link out of the folder
symlinkSync(join(src, "b.png"), join(sub, "inside.png")); // a file link within it
const P = join(tmp, "proj");
api.create(P, { width: 320, height: 180, fps: 24 });
await applyLatest(P, [{ op: "import_media", path: join(src, "b.png"), id: "bee" }]);
{
  const plan: any = await api.importPlan(P, { paths: [src] });
  const by = (n: string) => plan.items.find((i: any) => i.name === n);
  check("a folder's plan lists every file under it, subfolders included, sorted, and writes nothing",
    ["a.mp4", "b.png", "day 2/c.wav", "day 2/a copy.mp4", "notes.txt", ".DS_Store", "day 2/broken.mov", "linked-folder"].every((n) => by(n)) && plan.revision === (await rev(P)), plan.items.map((i: any) => i.name));
  check("  a file already imported is in_project with its asset id", by("b.png").status === "in_project" && by("b.png").asset === "bee", by("b.png"));
  check("  the same bytes under another name is a duplicate of the first", by("day 2/a copy.mp4").status === "duplicate" && by("day 2/a copy.mp4").duplicate_of === "a.mp4", by("day 2/a copy.mp4"));
  check("  a text file, a hidden file and a symlinked folder are unsupported with the reason, never skipped silently",
    by("notes.txt").status === "unsupported" && /\.txt/.test(by("notes.txt").reason) && by(".DS_Store").status === "unsupported" && /hidden/.test(by(".DS_Store").reason)
    && by("linked-folder").status === "unsupported" && /symlinked folder/.test(by("linked-folder").reason), [by("notes.txt"), by(".DS_Store"), by("linked-folder")]);
  check("  a file link that leaves the folder is unsupported with the reason and is never probed or copied; one that stays inside it is a file of the folder", by("leak.png").status === "unsupported" && /outside the folder/.test(by("leak.png").reason) && by("day 2/inside.png").status !== "unsupported", [by("leak.png"), by("day 2/inside.png")]);
  check("  counts add up", Object.values(plan.counts as Record<string, number>).reduce((a, b) => a + b, 0) === plan.items.length && plan.counts.new === 3, plan.counts);

  const r0 = await rev(P);
  check("an import at a stale revision is a conflict and changes nothing", await code(api.importFiles(P, { paths: [src], revision: r0 - 1, author: "test" })) === "conflict" && (await rev(P)) === r0);
  check("  selecting a file the plan does not offer is bad_value", await code(api.importFiles(P, { paths: [src], select: ["notes.txt"], revision: r0, author: "test" })) === "bad_value");
  const seen: number[] = [];
  const r: any = await api.importFiles(P, { paths: [src], revision: r0, author: "test", progress: (d, n) => seen.push(d / n) });
  const st = (n: string) => r.items.find((i: any) => i.name === n);
  check("the import probes the new files and imports the good ones in one batch (one revision, one undo step)",
    r.revision === r0 + 1 && r.imported === 2 && st("a.mp4").status === "imported" && st("day 2/c.wav").status === "imported" && (await api.history(P)).undo.length === 2, { rev: r.revision, imported: r.imported, items: r.items.map((i: any) => [i.name, i.status]) });
  check("  a file that is not really media fails with ffprobe's reason and is left out, the others land", st("day 2/broken.mov").status === "failed" && /ffprobe/.test(st("day 2/broken.mov").reason), st("day 2/broken.mov"));
  check("  progress rises to 1", seen.length > 0 && seen.every((v, i) => i === 0 || v >= seen[i - 1]) && Math.abs(seen.at(-1)! - 1) < 1e-9, seen);
  const again: any = await api.importPlan(P, { paths: [src] });
  check("  a second plan lists the imported files as in_project: a retry imports nothing twice", ["a.mp4", "day 2/c.wav"].every((n) => again.items.find((i: any) => i.name === n).status === "in_project"), again.items.map((i: any) => [i.name, i.status]));
  const before = readdirSync(join(P, "media"));
  writeFileSync(join(P, "media", "fresh.png"), "someone else's file");
  const cp: any = await api.importFiles(P, { paths: [fresh], copy: true, revision: await rev(P), author: "test" }).catch((e) => e);
  check("copy=true copies into media/ under a free name, never over another file", cp.imported === 1 && readFileSync(join(P, "media", "fresh.png"), "utf8") === "someone else's file"
    && existsSync(join(P, "media", "fresh-1.png")) && (await api.info(P, "json")).timeline.assets[cp.items[0].asset].path === "media/fresh-1.png", { cp, before, after: readdirSync(join(P, "media")) });
  check("the CLI import --plan prints the plan; import needs --revision", (() => {
    const pl = runCli(["import", src, "--plan", "-p", P], { author: "test" }), nr = runCli(["import", src, "-p", P], { author: "test" });
    return pl.status === 0 && pl.json?.items?.length === again.items.length && nr.status !== 0 && nr.json?.error?.code === "missing_revision";
  })());
}

{ // select imports only what it names; a cancel after the first probe imports nothing and a later run takes the whole plan
  const C = join(tmp, "cancel-proj"); api.create(C, { width: 320, height: 180, fps: 24 });
  const ctl = new AbortController();
  const running = api.importFiles(C, { paths: [src], revision: 0, author: "test", signal: ctl.signal, progress: () => ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })) });
  check("a cancelled import ends aborted and imports nothing", (await code(running)) === "aborted" && (await rev(C)) === 0);
  const one: any = await api.importFiles(C, { paths: [src], select: ["b.png"], revision: 0, author: "test" });
  check("  select imports only the named files and marks the other new ones not selected", one.imported === 1 && one.items.find((i: any) => i.name === "b.png").status === "imported"
    && one.items.find((i: any) => i.name === "a.mp4").status === "skipped" && one.items.find((i: any) => i.name === "a.mp4").reason === "not selected", one.items.map((i: any) => [i.name, i.status]));
}

{ // a file named on its own is probed, whatever its extension: only a folder walk filters by name
  const named = join(tmp, "named"); mkdirSync(named);
  const ts = join(named, "interview.ts"), lot = join(named, "anim.lottie");
  ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=1", "-c:v", "mpeg2video", "-f", "mpegts", ts);
  writeFileSync(lot, JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 100, h: 100, layers: [] }));
  const N = join(tmp, "nproj"); api.create(N, { width: 320, height: 180, fps: 24 });
  const walked: any = await api.importPlan(N, { paths: [named] }), named2: any = await api.importPlan(N, { paths: [ts, lot] });
  check("a .ts and a .lottie found by walking a folder are unsupported; named on their own they are new", walked.items.every((i: any) => i.status === "unsupported") && named2.items.every((i: any) => i.status === "new"),
    { walked: walked.items.map((i: any) => [i.name, i.status]), named: named2.items.map((i: any) => [i.name, i.status, i.reason]) });
  const im: any = await api.importFiles(N, { paths: [ts, lot], revision: 0, author: "test" });
  check("  and the import probes and imports them", im.imported === 2, im.items.map((i: any) => [i.name, i.status, i.reason]));
}

check("safeName turns a name from elsewhere into a plain file name: no folder parts, control characters or leading dot, the extension kept",
  ING.safeName("../../evil.wav") === "_.._evil.wav" && ING.safeName(".a:b\u0001.png") === "a_b_.png" && ING.safeName("x".repeat(300) + ".mp4") === "x".repeat(196) + ".mp4",
  [ING.safeName("../../evil.wav"), ING.safeName(".a:b\u0001.png")]);

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
