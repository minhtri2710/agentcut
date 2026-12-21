// A portable copy (package): a new project folder with the current timeline and every file it uses under relative paths. The copy is moved away and the
// originals are made unreadable; it must open, validate, draw the same frames and mix the same sound, take edits, and say what it left out.
// Run: bun tests/portable.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakePath, writeFake } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli } from "./harness.ts";

const tmp = makeTmp("portable");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e?.code ?? String(e));
const info = (P: string) => api.info(P, "json") as Promise<any>;
const same = (a: Buffer, b: Buffer) => a.length === b.length && a.equals(b);

// a matte the fake helper makes (left half transparent), so remove_background has a cached file to carry
const fake = fakePath(join(tmp, "fake-uv"));
writeFake(fake, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const enc = job.kind === "image" ? ["-frames:v", "1", "-f", "image2", "-c:v", "png"] : ["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov"];
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, ...enc, job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 1 }));
`);
process.env.AGENTCUT_UV = fake;
mkdirSync(join(process.env.AGENTCUT_CACHE!, "models", "u2netp"), { recursive: true });
writeFileSync(join(process.env.AGENTCUT_CACHE!, "models", "u2netp", "u2netp.onnx"), "");

// sources outside the project, two of them with the same name in different folders, one linked, one a copy of another's bytes
const ext = join(tmp, "elsewhere"), a1 = join(ext, "a"), a2 = join(ext, "b");
mkdirSync(a1, { recursive: true }); mkdirSync(a2, { recursive: true });
ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=330:duration=3", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(a1, "clip.mp4"));
ff("-f", "lavfi", "-i", "color=c=blue:s=320x180:rate=24:d=3", "-pix_fmt", "yuv420p", join(a2, "clip.mp4"));
ff("-f", "lavfi", "-i", "color=c=orange:s=200x200", "-frames:v", "1", join(ext, "logo.png"));
copyFileSync(join(ext, "logo.png"), join(a2, "logo copy.png"));
ff("-f", "lavfi", "-i", "sine=frequency=550:duration=4", join(ext, "music.wav"));
symlinkSync(join(ext, "music.wav"), join(ext, "music-link.wav"));
ff("-f", "lavfi", "-i", "color=c=gray:s=200x200", "-frames:v", "1", join(ext, "unused.png"));
writeFileSync(join(ext, "subs.srt"), "1\n00:00:00,200 --> 00:00:01,400\nportable words\n");
writeFileSync(join(ext, "warm.cube"), ["LUT_3D_SIZE 2", ...[0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${Math.min(1, r * 1.0)} ${g * 0.8} ${b * 0.6}`)))].join("\n") + "\n");
const FONT = ["/System/Library/Fonts/Supplemental/Andale Mono.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "C:\\Windows\\Fonts\\arial.ttf"].find(existsSync);
const font = FONT ? join(ext, "Brand.ttf") : undefined;
if (FONT) writeFileSync(font!, Buffer.concat([readFileSync(FONT), Buffer.from([0])])); // its own bytes: the same bytes as fonts/House.ttf would be copied once

const P = join(tmp, "proj");
api.create(P, { width: 320, height: 180, fps: 24 });
if (FONT) copyFileSync(FONT, join(P, "fonts", "House.ttf"));
ff("-f", "lavfi", "-i", "color=c=green:s=320x180:rate=24:d=2", "-pix_fmt", "yuv420p", join(P, "media", "inside.mp4"));
await applyLatest(P, [
  { op: "import_media", path: join(ext, "unused.png"), id: "spare" },
  { op: "add_clip", track: "main", src: join(a1, "clip.mp4"), id: "v1", duration: 2, filters: [{ type: "lut", path: join(ext, "warm.cube") }] },
  { op: "add_clip", track: "main", src: join(a2, "clip.mp4"), id: "v2", duration: 2 },
  { op: "add_clip", track: "main", src: join(P, "media", "inside.mp4"), id: "v3", duration: 1 },
  { op: "add_clip", track: "overlay", src: join(ext, "logo.png"), id: "lg", at: 0.5, duration: 2, size: [80, 80], position: "top_right" },
  { op: "add_clip", track: "overlay", src: join(a2, "logo copy.png"), id: "lg2", at: 3, duration: 1, size: [60, 60], position: "bottom_left" },
  { op: "add_clip", track: "music", src: join(ext, "music-link.wav"), id: "mu", until_end: true },
  { op: "add_captions", srt: join(ext, "subs.srt"), id: "cap", font_size: 28 },
  ...(FONT ? [{ op: "add_clip", track: "text", text: "Brand", id: "tx", at: 1, duration: 2, font: font!, font_size: 40 }] : []),
  { op: "make_compound", ids: ["lg2"], name: "nested" },
]);
await applyLatest(P, [{ op: "remove_background", id: "v3" }]);
await api.prepare(P);
const src = await info(P);
check("the source project is built: assets outside and inside it, a LUT, an srt, a font file, a compound, a prepared matte", (await api.validate(P)).valid && !!src.timeline.assets.spare, (await api.validate(P)));
const frames = async (Q: string) => Promise.all([0.6, 1.2, 2.5, 3.2, 4.4].map(async (t) => (await api.frameImage(Q, t, { format: "png" })).data as Buffer));
const before = await frames(P);
const srcTree = () => spawnSync("sh", ["-c", `cd '${P}' && find . -type f ! -path './previews/*' ! -path './.agentcut/lock' -print0 | LC_ALL=C sort -z | xargs -0 shasum`], { encoding: "utf8" }).stdout;
const tree0 = srcTree(), extTree0 = spawnSync("sh", ["-c", `cd '${ext}' && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum`], { encoding: "utf8" }).stdout;

// ---------------------------------------------------------------- refusals before anything is written
check("package into the project (outside renders/) is refused", await code(api.packageProject(P, { out: join(P, "copy") })) === "bad_value");
mkdirSync(join(tmp, "taken"));
check("package into an existing folder is refused (never written into or over)", await code(api.packageProject(P, { out: join(tmp, "taken") })) === "exists" && readdirSync(join(tmp, "taken")).length === 0);
check("package at a stale revision is a conflict and writes nothing", await code(api.packageProject(P, { out: join(tmp, "stale"), revision: src.revision - 1 })) === "conflict" && !existsSync(join(tmp, "stale")));
{ // a cancel mid-copy leaves no folder behind
  const ctl = new AbortController();
  const run = api.packageProject(P, { out: join(tmp, "cancelled"), signal: ctl.signal, progress: () => ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })) });
  check("a cancelled package ends aborted and leaves neither the folder nor its hidden build folder", await code(run) === "aborted" && !existsSync(join(tmp, "cancelled")) && !readdirSync(tmp).some((n) => n.startsWith(".cancelled")), readdirSync(tmp));
}

// a copy whose process was killed left its hidden build folder: the next copy into that folder's parent removes it (its pid is gone)
const leftover = join(tmp, "out", `.Pet portable.portable-${spawnSync(process.execPath, ["-e", "0"]).pid}-0123456789ab`);
mkdirSync(join(leftover, "media"), { recursive: true }); writeFileSync(join(leftover, "media", "half.mp4"), "half");

// ---------------------------------------------------------------- the copy
const out = join(tmp, "out", "Pet portable");
const seen: number[] = [];
const res: any = await api.packageProject(P, { out, revision: src.revision, progress: (d, n) => seen.push(d / n) });
check("  a dead copy's hidden build folder beside it is removed", !existsSync(leftover), readdirSync(join(tmp, "out")));
const Q = join(tmp, "moved", "Pet portable");
mkdirSync(join(tmp, "moved"));
renameSync(out, Q);
const tl = JSON.parse(readFileSync(join(Q, "project.json"), "utf8"));
const body = readFileSync(join(Q, "project.json"), "utf8");
check("package: a new project at revision 0 with no history, nothing naming the original's folders", tl.revision === 0 && readdirSync(join(Q, ".agentcut", "history", "undo")).length === 0
  && !body.includes(tmp) && !body.includes(P) && readdirSync(join(Q, "renders")).length === 0, { rev: tl.revision, abs: body.match(/"\/[^"]+"/g) });
const paths = Object.fromEntries(Object.entries(tl.assets).map(([k, a]: any) => [k, a.path]));
check("  media from outside go to media/ under safe names; the same name from another folder becomes name-1; a file inside keeps its path",
  paths.v1 === undefined && Object.values(paths).includes("media/clip.mp4") && Object.values(paths).includes("media/clip-1.mp4") && Object.values(paths).includes("media/inside.mp4"), paths);
const assetOf = (id: string) => tl.tracks.flatMap((t: any) => t.clips).concat(tl.tracks.flatMap((t: any) => t.clips).flatMap((c: any) => (c.tracks ?? []).flatMap((t: any) => t.clips))).find((c: any) => c.id === id)?.asset;
check("  the same bytes under two names are copied once and both assets point at it", paths[assetOf("lg")] === paths[assetOf("lg2")] && res.shared >= 1 && readdirSync(join(Q, "media")).filter((n) => n.endsWith(".png")).length === 1, { paths, shared: res.shared, media: readdirSync(join(Q, "media")) });
check("  a symlinked source is copied as a regular file", paths[assetOf("mu")] === "media/music-link.wav" && lstatSync(join(Q, "media", "music-link.wav")).isFile(), paths[assetOf("mu")]);
check("  an asset no clip uses is left out and named", !tl.assets.spare && res.omitted.some((o: any) => o.kind === "asset" && o.id === "spare"), res.omitted);
const clips = tl.tracks.flatMap((t: any) => t.clips);
check("  the LUT and the srt are copied with relative paths", clips.find((c: any) => c.id === "v1").filters[0].path === "media/warm.cube" && clips.find((c: any) => c.id === "cap").srt === "media/subs.srt"
  && existsSync(join(Q, "media", "warm.cube")) && existsSync(join(Q, "media", "subs.srt")));
if (FONT) check("  a font file is copied into fonts/ and the project's fonts/ comes along", clips.find((c: any) => c.id === "tx").font === "fonts/Brand.ttf" && existsSync(join(Q, "fonts", "House.ttf")));
check("  the cached matte comes along (keyed by bytes, so it still applies)", readdirSync(join(Q, ".agentcut", "cache")).some((n) => n.startsWith("matte-")) && res.copied.some((c: any) => c.role === "cache"), res.copied);
check("  previews/, renders/ and history are not copied; progress rises to 1", readdirSync(join(Q, "previews")).length === 0 && seen.at(-1) === 1, readdirSync(join(Q, "previews")));
check("the original is unchanged, files and timeline", srcTree() === tree0 && spawnSync("sh", ["-c", `cd '${ext}' && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum`], { encoding: "utf8" }).stdout === extTree0);

// ---------------------------------------------------------------- the originals gone
renameSync(ext, ext + "-gone"); renameSync(P, P + "-gone");
const qv = await api.validate(Q);
check("with the originals gone the copy validates", qv.valid === true, qv);
const after = await frames(Q);
check("  and draws the same frames (LUT, srt captions, font, compound, matte)", after.every((f, i) => same(f, before[i])), after.map((f, i) => same(f, before[i])));
const wav = join(tmp, "q.wav"), wavP = join(tmp, "p.wav");
const qa: any = await api.render(Q, { out: wav });
renameSync(ext + "-gone", ext); renameSync(P + "-gone", P);
await api.render(P, { out: wavP });
check("  its sound is the original's (an audio render of each)", same(readFileSync(wav), readFileSync(wavP)) && qa.has_audio !== false, { q: readFileSync(wav).length, p: readFileSync(wavP).length });
renameSync(ext, ext + "-gone"); renameSync(P, P + "-gone");
const ed = await applyLatest(Q, [{ op: "trim_clip", id: "v2", trim_end: 0.5 }, { op: "add_clip", track: "text", text: "after the move", at: 0, duration: 1 }]);
check("  and takes edits (revision 1, one undo step) and undo", ed.revision === 1 && (await api.undo(Q, 1, 1)).revision === 2, ed);
{ // the files' versions that key the UI's Play cache: a relative LUT, srt or font of the copy rewritten in place changes them
  const { timelineStamps } = await import("../src/file-stamp.ts"), { Project } = await import("../src/project.ts");
  const qp = new Project(Q), qtl = qp.load(), s0 = timelineStamps(qp, qtl);
  const lut = join(Q, "media", "warm.cube"), was = readFileSync(lut, "utf8");
  writeFileSync(lut, was + "\n");
  check("  the copy's file versions (the Play cache key) follow a relative LUT changed in place", timelineStamps(qp, qtl) !== s0 && s0.includes(lut));
  writeFileSync(lut, was);
}
renameSync(ext + "-gone", ext); renameSync(P + "-gone", P);

// ---------------------------------------------------------------- what cannot be copied is named
rmSync(join(ext, "subs.srt"));
const missing: any = await api.packageProject(P, { out: join(tmp, "with-missing") });
check("a missing file is named in omitted with where the copy expects it, and the copy is still made", missing.omitted.some((o: any) => o.kind === "srt" && o.name === "subs.srt" && /media\/subs\.srt/.test(o.reason))
  && JSON.parse(readFileSync(join(tmp, "with-missing", "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "cap").srt === "media/subs.srt", missing.omitted);
writeFileSync(join(ext, "subs.srt"), "1\n00:00:00,200 --> 00:00:01,400\nportable words\n");
if (process.platform !== "win32") {
  chmodSync(join(ext, "music.wav"), 0o000);
  const unread = await code(api.packageProject(P, { out: join(tmp, "unreadable") }));
  chmodSync(join(ext, "music.wav"), 0o644);
  check("a source that cannot be read fails the copy and leaves no folder", unread !== "ok" && !existsSync(join(tmp, "unreadable")) && !readdirSync(tmp).some((n) => n.startsWith(".unreadable")), unread);
}
const inc: any = await api.packageProject(P, { out: join(tmp, "with-unused"), includeUnused: true });
check("include_unused keeps the asset no clip uses", JSON.parse(readFileSync(join(tmp, "with-unused", "project.json"), "utf8")).assets.spare?.path === "media/unused.png" && !inc.omitted.some((o: any) => o.id === "spare"));
const inR: any = await api.packageProject(P, { out: join(P, "renders", "pkg") });
check("a copy into a new folder under the project's renders/ is allowed and does not copy itself", existsSync(join(P, "renders", "pkg", "project.json")) && !existsSync(join(P, "renders", "pkg", "renders", "pkg")), inR.output);

// ---------------------------------------------------------------- what the project's fonts/ and the missing files do not smuggle in
if (FONT) {
  const Z = join(tmp, "zproj"), outside = join(tmp, "outside-fonts");
  mkdirSync(outside, { recursive: true });
  api.create(Z, { width: 320, height: 180, fps: 24 });
  ff("-f", "lavfi", "-i", "color=c=green:s=320x180:rate=24:d=2", "-pix_fmt", "yuv420p", join(Z, "media", "clip.mp4"));
  writeFileSync(join(outside, "private.txt"), "not for the copy");
  copyFileSync(FONT, join(outside, "Far.ttf"));
  copyFileSync(FONT, join(Z, "fonts", "Used.ttf"));
  writeFileSync(join(Z, "fonts", "notes.txt"), "a note that is not a font");
  writeFileSync(join(Z, "fonts", "Fake.ttf"), "this is not a font");
  symlinkSync(join(outside, "private.txt"), join(Z, "fonts", "Link.ttf")); // named like a font, leads outside
  symlinkSync(join(outside, "Far.ttf"), join(Z, "fonts", "FarLink.ttf")); // a real font, but elsewhere
  await applyLatest(Z, [{ op: "add_clip", track: "main", src: join(Z, "media", "clip.mp4"), id: "z1", duration: 1 }]);
  const zo = join(tmp, "zcopy"), zr: any = await api.packageProject(Z, { out: zo });
  const inCopy = readdirSync(join(zo, "fonts"));
  check("fonts/ carries only valid font files inside it: a note, a file that is not a font and links to files outside are left behind, and each is named in omitted", inCopy.join() === "Used.ttf"
    && ["notes.txt", "Fake.ttf", "Link.ttf", "FarLink.ttf"].every((n) => zr.omitted.some((o: any) => o.kind === "fonts_dir" && o.name === n && o.reason.length > 10)), { inCopy, omitted: zr.omitted });
  check("  nothing from outside the project (the text file behind a link) is anywhere in the copy", !spawnSync("grep", ["-rl", "not for the copy", zo], { encoding: "utf8" }).stdout.trim());
}
{ // a missing file's name is reserved: a present file with the same base name keeps its own, whatever the order
  for (const order of ["missing first", "present first"] as const) {
    const M = join(tmp, "mproj-" + order.replace(" ", "-")), E = join(tmp, "melse-" + order.replace(" ", "-"));
    mkdirSync(E, { recursive: true });
    api.create(M, { width: 320, height: 180, fps: 24 });
    ff("-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", join(E, "logo.png"));
    ff("-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", join(E, "gone.png"));
    ff("-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", join(M, "media", "logo.png"));
    const ops = [{ op: "import_media", path: join(E, "gone.png"), id: "lost" }, { op: "import_media", path: join(E, "logo.png"), id: "here" }];
    await applyLatest(M, order === "missing first" ? ops : [...ops].reverse());
    await applyLatest(M, [{ op: "add_clip", track: "main", asset: "lost", id: "m1", duration: 1 }, { op: "add_clip", track: "main", asset: "here", id: "m2", duration: 1 }]);
    const tlm = (await info(M)).timeline; tlm.assets.lost.path = join(E, "elsewhere", "logo.png"); // missing, and the same base name as the present one
    writeFileSync(join(M, "project.json"), JSON.stringify(tlm));
    const mo = join(tmp, "mcopy-" + order.replace(" ", "-")), mr: any = await api.packageProject(M, { out: mo });
    const pj = JSON.parse(readFileSync(join(mo, "project.json"), "utf8")), got = [pj.assets.lost.path, pj.assets.here.path];
    check("a missing file and a present one with the same base name (" + order + "): each gets its own name; the present one is the copy's file, the missing one is named in omitted and does not resolve to it", got[0] !== got[1] && existsSync(join(mo, got[1])) && !existsSync(join(mo, got[0])) && mr.omitted.some((o: any) => o.id === "lost" && o.reason.includes(got[0])), { got, omitted: mr.omitted });
  }
}

if (FONT) { // a font a clip names from outside and a font of the project's fonts/ with the same file name: both come along, the project's keeps its name
  const F = join(tmp, "fproj"), dl = join(tmp, "downloads");
  mkdirSync(dl, { recursive: true });
  api.create(F, { width: 320, height: 180, fps: 24 });
  copyFileSync(FONT, join(F, "fonts", "Regular.ttf"));
  writeFileSync(join(dl, "Regular.ttf"), Buffer.concat([readFileSync(FONT), Buffer.from([0])])); // another font file: other bytes
  await applyLatest(F, [{ op: "add_clip", track: "text", text: "from downloads", id: "ft", at: 0, duration: 1, font: join(dl, "Regular.ttf") }]);
  const fo = join(tmp, "fcopy"), fr: any = await api.packageProject(F, { out: fo });
  const ft = JSON.parse(readFileSync(join(fo, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "ft").font;
  check("a clip's font from outside named like a font of the project's fonts/: the project's keeps fonts/<name>, the clip's gets its own file",
    readFileSync(join(fo, "fonts", "Regular.ttf")).equals(readFileSync(join(F, "fonts", "Regular.ttf"))) && ft !== "fonts/Regular.ttf" && readFileSync(join(fo, ft)).equals(readFileSync(join(dl, "Regular.ttf"))),
    { font: ft, fonts: readdirSync(join(fo, "fonts")), omitted: fr.omitted });
}

// ---------------------------------------------------------------- CLI
const cl = runCli(["package", join(tmp, "cli-copy"), "-p", P, "--revision", String((await info(P)).revision)], { author: "test" });
const cn = runCli(["package", "-p", P], { author: "test" });
check("CLI package DIR writes the copy; without DIR it is a usage error", cl.status === 0 && cl.json?.files > 0 && existsSync(join(tmp, "cli-copy", "project.json")) && cn.status !== 0 && cn.json?.error?.code === "usage", { cl: cl.json, cn: cn.json });

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
