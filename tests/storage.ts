// Storage: what a project and the user cache hold, by owner and kind (user data that is never removed; generated files that are made again when needed;
// scratch), which generated files the timeline uses now and which are stale, a preview of what a cleanup frees, the cleanup itself, and the files a live
// reader holds (this process or another) that no cleanup removes. Isolated fixtures only (a tmp AGENTCUT_CACHE and project).
// Run: bun tests/storage.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli, sleep, until } from "./harness.ts";

const tmp = makeTmp("storage");
process.env.AGENTCUT_HOME = join(tmp, "home");
const UC = join(tmp, "cache");
process.env.AGENTCUT_CACHE = UC;
const api = await import("./author-api.ts");
const { holdFile, releaseFile } = await import("../src/holds.ts");
const { playName, playNamer, playStale } = await import("../src/preview-names.ts");
const { closeFrameCache } = await import("../src/frame-cache.ts");
const { VERSION } = await import("../src/version.ts");
const t0 = performance.now();
const rel = (P: string, f: string) => f.slice(P.length + 1).replaceAll("\\", "/");
const tree = (d: string) => JSON.stringify(readdirSync(d, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name !== "lock").map((e) => join(e.parentPath, e.name)).sort()
  .map((f) => [f, createHash("sha256").update(readFileSync(f)).digest("hex")]));

const fake = fakePath(join(tmp, "fake-uv"));
writeFake(fake, `import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
if (job.cmd === "separate") { // the voice stem is silence, the music stem the source
  for (const [out, gain] of [[job.out, 0], [job.out_music, 1]]) {
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-map", "0:a:0", "-af", "aresample=44100,volume=" + gain, "-ac", "2", "-c:a", "flac", "-f", "flac", out], { encoding: "utf8" });
    if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
  }
  process.stdout.write(JSON.stringify({ samples: 1 })); process.exit(0);
}
if (job.cmd !== "matte") { process.stdout.write(JSON.stringify({ samples: [{ t: 0, x: 0.5, y: 0.5, kind: "face" }] })); process.exit(0); }
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 1 }));
`);
process.env.AGENTCUT_UV = fake;
mkdirSync(join(UC, "models", "u2netp"), { recursive: true });
writeFileSync(join(UC, "models", "u2netp", "u2netp.onnx"), Buffer.alloc(2048));

const P = join(tmp, "proj");
api.create(P, { width: 320, height: 180, fps: 24 });
ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=3", "-pix_fmt", "yuv420p", join(P, "media", "a.mp4"));
ff("-f", "lavfi", "-i", "color=c=blue:s=320x180:rate=24:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(P, "media", "b.mp4"));
writeFileSync(join(P, "fonts", "Mine.ttf"), Buffer.alloc(1000));
await applyLatest(P, [{ op: "add_clip", track: "main", src: join(P, "media", "a.mp4"), id: "v1", duration: 2 }, { op: "add_clip", track: "main", src: join(P, "media", "b.mp4"), id: "v2", duration: 2 }]);
await applyLatest(P, [{ op: "remove_background", id: "v1" }]);
await api.prepare(P);
const old = api.openProject(P).load();
await applyLatest(P, [{ op: "add_marker", t: 1 }]);
const p = api.openProject(P), tl = p.load();
await api.render(P, { out: join(P, "renders", "cut.mp4"), workers: 1, sheet: false });
const cache = join(P, ".agentcut", "cache"), pv = join(P, "previews");
const matte = readdirSync(cache).find((n) => n.startsWith("matte-"))!;
writeFileSync(join(cache, "subject-0123456789abcdef0123.json"), "{}".padEnd(3000));
mkdirSync(join(pv, "ui", "library"), { recursive: true }); mkdirSync(join(pv, "chat"));
const playOld = join(pv, "ui", playName(p, old, 0, 24, true)), playNow = join(pv, "ui", playName(p, tl, 0, 24, true));
for (const f of [playOld, playNow]) writeFileSync(f, Buffer.alloc(5000));
writeFileSync(join(pv, "ui", "library", `look-warm-0.0.1.jpg`), Buffer.alloc(800));
writeFileSync(join(pv, "ui", "library", `look-warm-${VERSION}.jpg`), Buffer.alloc(800));
writeFileSync(join(cache, "words-0123456789abcdef01234567.json"), "{}");
writeFileSync(join(pv, "chat", `frame-r${old.revision}-0.500-abcdef.jpg`), Buffer.alloc(700));
writeFileSync(join(pv, "chat", `frame-r${tl.revision}-0.500-abcdef.jpg`), Buffer.alloc(700));
await api.frame(P, 0.5);
// the user cache: two proxies, a LUT, a model (above), the font list, and folders AgentCut does not own
mkdirSync(join(UC, "proxies"), { recursive: true }); mkdirSync(join(UC, "luts")); mkdirSync(join(UC, "unrelated"));
const prox = ["a", "b"].map((c) => join(UC, "proxies", c.repeat(40) + ".mp4"));
prox.forEach((f, i) => { writeFileSync(f, Buffer.alloc(4096)); utimesSync(f, 1000 + i, 1000 + i); });
writeFileSync(join(UC, "luts", "f".repeat(64) + ".cube"), "LUT");
writeFileSync(join(UC, "unrelated", "keep.bin"), "mine");
writeFileSync(join(UC, "proxies", "notes.txt"), "not a proxy");

// ---------------------------------------------------------------- inventory
console.log("inventory");
const info: any = await api.cache.info(P);
check("user data is listed by kind and never reclaimable: media, exports, fonts, history", info.user.media.files === 2 && info.user.renders.files === 1 && info.user.fonts.files === 1 && info.user.history.files >= 3
  && info.user.media.mb > 0, info.user);
check("  generated files by kind: the matte the timeline uses, an analysis it does not, a transcript of no current file (stale)", info.cache.kinds.matte.files === 1 && info.cache.kinds.matte.referenced === 1 && info.cache.kinds.subject.files === 1 && info.cache.kinds.subject.referenced === 0
  && info.cache.kinds.words?.stale === 1 && info.cache.kinds.words.referenced === 0, info.cache.kinds);
check("  previews by kind, with what is stale: a Play of an older revision, a library still of another version, a chat frame of an older revision",
  info.previews.kinds.play.files === 2 && info.previews.kinds.play.stale === 1 && info.previews.kinds.library.stale === 1 && info.previews.kinds.chat.stale === 1
  && info.previews.kinds.frames.files >= 1, info.previews.kinds);
check("  the user cache: proxies (their budget), LUTs, models (downloads: never removed by a cleanup); other folders are not AgentCut's and not counted",
  info.shared.proxies.files === 2 && info.shared.proxies.max_mb === 1024 && info.shared.luts.files === 1 && info.shared.luts.removable === true && info.shared.analyses.removable === true && info.shared.models.files === 1 && info.shared.models.removable === false
  && !JSON.stringify(info.shared).includes("unrelated"), info.shared);
check("  ages: the oldest and newest file of each area", typeof info.cache.oldest_days === "number" && typeof info.previews.newest_days === "number");
const dry: any = await api.cache.prune(P, { dryRun: true });
check("  reclaimable is what a cleanup would remove now: everything generated the timeline does not use", info.reclaimable.files === dry.removed.files && info.reclaimable.files === info.cache.files + info.previews.files - 1, { reclaimable: info.reclaimable, dry: dry.removed });

{ // a Play is what one AgentCut version draws: the names another version gives, from a process whose version.ts says so
  const src = (f: string) => JSON.stringify(resolve(import.meta.dir, "../src", f));
  const names = (version?: string): string[] => {
    const r = spawnSync(process.execPath, ["--no-install", "-e", `const v = ${JSON.stringify(version ?? null)};
if (v) Bun.plugin({ name: "version", setup(b) { b.onLoad({ filter: /[\\\\/]src[\\\\/]version\\.ts$/ }, () => ({ contents: "export const VERSION = " + JSON.stringify(v), loader: "ts" })); } });
const { openProject } = await import(${src("api.ts")}), { playName } = await import(${src("preview-names.ts")}), { VERSION } = await import(${src("version.ts")});
const p = openProject(${JSON.stringify(P)}), tl = p.load();
console.log(JSON.stringify([VERSION, playName(p, tl, 0, 24, true), playName(p, tl, 0, 24, false)]));`], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  };
  const now = [true, false].map((quick) => playName(p, tl, 0, 24, quick)), namer = playNamer(p, tl);
  const [same, ...mine] = names(), [other, ...theirs] = names("0.0.1");
  check("a Play made by another AgentCut version has another name and is stale; the same version in another process gives the same name", same === VERSION && other === "0.0.1"
    && now.every((n, i) => mine[i] === n && theirs[i] !== n && !playStale(n, namer) && playStale(theirs[i], namer)), { now, mine, theirs });
}

// ---------------------------------------------------------------- preview, then cleanup
console.log("preview and cleanup");
const before = tree(P), ucBefore = tree(UC);
const prev: any = await api.cache.prune(P, { maxMb: 0, dryRun: true });
check("a dry run lists what would go (stale first) and removes nothing", prev.dry_run === true && prev.removed.files > 0 && tree(P) === before && tree(UC) === ucBefore
  && prev.files.includes(rel(P, playOld)) && prev.files.indexOf(rel(P, playOld)) < prev.files.indexOf(rel(P, playNow)), prev);
const frames0 = await Promise.all([0.5, 2.5].map(async (t) => (await api.frameImage(P, t, { format: "png", reuse: true })).data as Buffer));
const heldRun: any = await api.cache.prune(P, { maxMb: 0 });
check("a cleanup leaves the matte a cached picture reader holds (and says so)", existsSync(join(cache, matte)) && heldRun.held.includes(rel(P, join(cache, matte))), heldRun);
{ // a reader's hold lasts until its decoder has exited: a cleanup in between would delete a file ffmpeg still has open (Windows refuses that)
  const { FrameSource, MATTE_FACTS } = await import("../src/media.ts");
  const { heldFiles } = await import("../src/holds.ts");
  const { realpathSync } = await import("node:fs");
  const mf = join(cache, matte), real = realpathSync(mf);
  await closeFrameCache(P); // the frame cache's own reader of the matte lets go first
  const src: any = new FrameSource({ path: mf, kind: "video", srcW: 320, srcH: 180, rate: 24, fit: "fill", box: [320, 180], facts: MATTE_FACTS, srcDuration: 3 });
  await src.readAt(0.5);
  const closing = src.close(), whileRunning = heldFiles().has(real);
  await closing;
  check("a reader that is closing holds its matte until its ffmpeg has exited, then lets go", whileRunning && !heldFiles().has(real), { whileRunning, after: heldFiles().has(real) });
}
const all: any = await api.cache.prune(P, { maxMb: 0 });
check("  once the reader is closed it goes too; user data stays: media, exports, fonts, history, project.json", !existsSync(join(cache, matte)) && all.removed_referenced >= 1
  && readdirSync(join(P, "media")).length === 2 && existsSync(join(P, "renders", "cut.mp4")) && existsSync(join(P, "fonts", "Mine.ttf")) && (await api.cache.info(P)).user.history.files === info.user.history.files, all);
check("  the user cache is not touched by a project cleanup", tree(UC) === ucBefore);
const nf: any = await api.frameImage(P, 0.5).catch((e) => e);
await api.prepare(P);
const frames1 = await Promise.all([0.5, 2.5].map(async (t) => (await api.frameImage(P, t, { format: "png" })).data as Buffer));
check("  what it removed is made again: prepare rebuilds the matte and the pictures are the same bytes", nf.code === "not_prepared" && frames1.every((f, i) => f.equals(frames0[i])));

// ---------------------------------------------------------------- other processes
console.log("files other processes hold");
const holder = (files: string[]) => {
  const ch = spawn(process.execPath, ["-e", `const h = await import(${JSON.stringify(resolve(import.meta.dir, "../src/holds.ts"))}); for (const f of ${JSON.stringify(files)}) h.holdFile(f); console.log("held"); setInterval(() => {}, 1000);`],
    { env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] });
  const ready = new Promise<void>((ok) => ch.stdout!.on("data", (d) => { if (String(d).includes("held")) ok(); }));
  return { ch, ready };
};
const m2 = readdirSync(cache).find((n) => n.startsWith("matte-"))!;
const h1 = holder([join(cache, m2)]), h2 = holder([join(cache, m2)]);
await Promise.all([h1.ready, h2.ready]);
const r1: any = await api.cache.prune(P, { maxMb: 0 });
h1.ch.kill("SIGKILL"); await new Promise((ok) => h1.ch.once("exit", ok));
const r2: any = await api.cache.prune(P, { maxMb: 0 });
check("a file two other processes hold stays while either is alive", existsSync(join(cache, m2)) && r1.held.length === 1 && r2.held.length === 1, { r1: r1.held, r2: r2.held });
h2.ch.kill("SIGKILL"); await new Promise((ok) => h2.ch.once("exit", ok));
const r3: any = await api.cache.prune(P, { maxMb: 0 });
check("  once both are gone (killed: no release) it is removed, and their lists with it", !existsSync(join(cache, m2)) && r3.held.length === 0 && readdirSync(join(UC, "held")).length === 0, { r3, held: readdirSync(join(UC, "held")) });
holdFile(prox[1]);
const px: any = await api.cache.prune(P, { area: "proxies", dryRun: true });
const pr: any = await api.cache.prune(P, { area: "proxies" });
releaseFile(prox[1]);
check("proxies: a cleanup of the shared proxies removes those no reader holds, never other files there", px.dry_run && existsSync(prox[0]) === false && existsSync(prox[1]) && pr.removed.files === 1
  && existsSync(join(UC, "proxies", "notes.txt")) && existsSync(join(UC, "unrelated", "keep.bin")) && existsSync(join(UC, "models", "u2netp", "u2netp.onnx")), { px, pr });

// ---------------------------------------------------------------- a run looked at while it stands still
const gate = join(tmp, "gate-bin"), realPath = process.env.PATH, realFf = realBin("ffmpeg");
/** what p makes, or its error: a run that does not end within two minutes fails its row, not the suite */
const ended = async (p: Promise<any>): Promise<{ r?: any; e?: string }> => {
  let timer: any;
  try { return await Promise.race([p.then((r) => ({ r }), (e) => ({ e: String(e?.message ?? e) })), new Promise<{ e: string }>((ok) => { timer = setTimeout(() => ok({ e: "still running after 120 s" }), 120_000); })]); }
  finally { clearTimeout(timer); }
};
/** f with an ffmpeg that stops, before it reads anything, where an argument holds mark, until cut is done */
const gated = async (mark: string, cut: () => void, f: () => Promise<any>) => {
  const at = join(tmp, "gate.at"), go = join(tmp, "gate.go");
  for (const x of [at, go]) rmSync(x, { force: true });
  fakeBin(gate, "ffmpeg", `{ const fs = await import("node:fs"); if (process.argv.some((a) => a.includes(${JSON.stringify(mark)}))) { fs.writeFileSync(${JSON.stringify(at)}, ""); while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 10)); } }
${passThrough(realFf)}`);
  process.env.PATH = gate + delimiter + realPath;
  const running = f().then((r) => ({ r }), (e) => ({ e }));
  try { if (await until(() => existsSync(at), 60_000)) cut(); }
  finally { writeFileSync(go, ""); await running; process.env.PATH = realPath; }
  const end: any = await running;
  if ("e" in end) throw end.e;
  return end.r;
};

// ---------------------------------------------------------------- a running render's prepared files
console.log("a render holds its mattes and stems until it ends");
{
  const { heldFiles } = await import("../src/holds.ts"), V = await import("../src/vision.ts"), { realpathSync } = await import("node:fs");
  for (const x of V.STEM_MODELS) { mkdirSync(join(UC, "models", x.name), { recursive: true }); writeFileSync(V.modelFile(x.name), ""); }
  const R = join(tmp, "inputs"), rc = join(R, ".agentcut", "cache");
  api.create(R, { width: 320, height: 180, fps: 24 });
  ff("-f", "lavfi", "-i", "sine=frequency=330:duration=3", join(R, "media", "song.wav"));
  await applyLatest(R, [{ op: "add_clip", track: "main", src: join(P, "media", "b.mp4"), id: "plain", duration: 2 }, { op: "add_clip", track: "main", src: join(P, "media", "a.mp4"), id: "cut", duration: 1 },
    { op: "add_clip", track: "music", src: join(R, "media", "song.wav"), id: "song", duration: 3 }]);
  await applyLatest(R, [{ op: "remove_background", id: "cut" }, { op: "separate_audio", id: "song", stem: "music" }]);
  await api.prepare(R);
  const full = api.openProject(R).load();
  /** saves the timeline, with or without the clips that need the prepared files. With the lock free, save has written before it first yields, so a
   *  render's callback that does not await it still changes the project while the render stands still */
  const put = (withClips: boolean) => {
    const q = api.openProject(R), next = structuredClone(full);
    next.revision = q.load().revision;
    if (!withClips) for (const t of next.tracks) t.clips = t.clips.filter((c) => c.id !== "cut" && c.id !== "song");
    return q.save(next, "edit", "test");
  };
  const digest = (f: string) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-map", "0", "-f", "md5", "-"], { encoding: "utf8" }).stdout.trim();
  /** what a run made, without its paths and times: the decoded output and the contact sheet's picture, or audio_check's numbers */
  const made = (r: any) => r.output ? JSON.stringify([digest(r.output), r.contact_sheet && digest(r.contact_sheet), r.contact_sheet_error]) : JSON.stringify({ ...r, image: undefined });
  const MATTE = /^matte-/, STEM = /^stems-.*\.music\.flac$/;
  /** run(cut) calls cut once while it runs: the clips are edited away and both this process and another prune. ends: the error of a run that does not finish */
  const row = async (name: string, needs: RegExp[], run: (cut: () => void) => Promise<any>, ends?: string) => {
    put(true); await api.prepare(R);
    const calm = ends ? {} : await ended(run(() => {})), want = calm.r ? made(calm.r) : calm.e;
    const names = readdirSync(rc).filter((n) => needs.some((x) => x.test(n))), real = names.map((n) => realpathSync(join(rc, n))), rels = names.map((n) => rel(R, join(rc, n)));
    let seen: any;
    // these hooks run inside another operation and stay synchronous: a prune with nothing in use deletes before its first await, so only its result is awaited later
    const cut = () => {
      put(false);
      const here = api.cache.prune(R), kept = names.filter((n) => existsSync(join(rc, n)));
      const other = runCli(["cache", "prune", "-p", R], { author: undefined }).json;
      seen = { here, other: other?.held, kept, still: names.filter((n) => existsSync(join(rc, n))) };
    };
    const got = await ended(run(cut));
    if (seen) seen.here = (await seen.here).held;
    check(`${name}: its clips edited away, a cleanup by this process and one by another leave the files it needs, listed in held`,
      names.length === needs.length && seen?.still.length === names.length && [seen.here, seen.other].every((h) => rels.every((x) => h?.includes(x))), { rels, seen });
    const have = got.r && made(got.r);
    check(ends ? "  it ends as asked" : "  it makes what it makes undisturbed", ends ? got.e === ends : have === want, { error: got.e, have, want });
    const left = real.filter((f) => heldFiles().has(f)), after: any = await api.cache.prune(R);
    check("  once it ended it holds nothing, and a plain cleanup removes them", !left.length && !after.held.length && rels.every((x) => after.files.includes(x)), { left, after });
  };
  const first = (f: () => void) => (d: number) => { if (d === 1) f(); };
  const video = (o: any) => api.render(R, { out: join(R, "renders", "o.mp4"), workers: 1, sheet: false, ...o });
  await row("a render whose matte is first needed at 2 s", [MATTE, STEM], (cut) => video({ progress: first(cut) }));
  await row("a render, before its sound is mixed", [MATTE, STEM], (cut) => video({ onPart: cut }));
  await row("a render by two workers", [MATTE, STEM], (cut) => video({ workers: 2, onPart: cut }));
  await row("a quick Play", [MATTE, STEM], (cut) => video({ draft: true, scale: 0.25, preview: true, onPart: cut }));
  await row("a render of an unsaved state", [MATTE, STEM], (cut) => api.stateRender(R, full, { out: join(R, "renders", "s.mp4"), start: 0, end: 3, progress: first(cut) }));
  await row("an audio-only render", [STEM], (cut) => gated(".graph.txt", cut, () => api.render(R, { out: join(R, "renders", "o.wav") })));
  await row("a render whose contact sheet is still to draw", [MATTE, STEM], (cut) => gated("freezedetect", cut, () => video({ sheet: true })));
  await row("audio_check", [STEM], (cut) => gated(".graph.txt", cut, () => api.audioCheck(R)));
  await row("a render that fails", [MATTE, STEM], (cut) => video({ progress: first(() => { cut(); throw new Error("stop here"); }) }), "stop here");
  await row("a render that is cancelled", [MATTE, STEM], (cut) => { const c = new AbortController(); return video({ signal: c.signal, progress: first(() => { cut(); c.abort(new Error("cancelled here")); }) }); }, "cancelled here");
  // a render lets go of its own hold only: another reader of the same files keeps its own
  put(true); await api.prepare(R);
  const both = readdirSync(rc).filter((n) => MATTE.test(n) || STEM.test(n)).map((n) => join(rc, n)), kept = () => both.map((f) => heldFiles().has(realpathSync(f))).join();
  both.forEach(holdFile);
  const third = await ended(video({})), mine = kept();
  both.forEach(releaseFile);
  check("a render that ends leaves another reader's hold on the same files", !!third.r && mine === "true,true" && kept() === "false,false", { e: third.e, mine, now: kept() });
}

// ---------------------------------------------------------------- what every project shares: the HDR LUTs and the analyses made with no project open
/** a cleanup of the shared area, or the code it was refused with */
const shared = async (o: Record<string, unknown> = {}): Promise<any> => { try { return await api.cache.prune(P, { area: "shared", ...o }); } catch (e: any) { return { code: e.code ?? String(e) }; } };
console.log("the shared area");
{
  const SU = join(tmp, "uc-shared"), was = process.env.AGENTCUT_CACHE, hex = (c: string, n: number) => c.repeat(n);
  const put = (...at: string[]) => { const f = join(SU, ...at); mkdirSync(join(f, ".."), { recursive: true, mode: 0o700 }); writeFileSync(f, "x".repeat(3000)); return f; };
  mkdirSync(SU, { mode: 0o700 });
  process.env.AGENTCUT_CACHE = SU;
  try {
    const goes = [put("luts", hex("a", 64) + ".cube"), put("luts", hex("b", 64) + ".cube"), put("luts", `${hex("a", 64)}.part-999999-${hex("c", 12)}.cube`), put("vision", `subject-${hex("d", 20)}.json`), put("vision", `subject-${hex("d", 20)}.part-999999-${hex("e", 12)}.json`)];
    const mine = [put("luts", `${hex("a", 64)}.part-${process.pid}-${hex("c", 12)}.cube`), put("vision", `subject-${hex("d", 20)}.part-${process.pid}-${hex("e", 12)}.json`)]; // this process is alive: the CLI below is another one
    const stays = [...mine, put("luts", "my-look.cube"), put("luts", hex("F", 64) + ".cube"), put("luts", "sub", hex("a", 64) + ".cube"), put("vision", "subject-mine.json"), put("vision", `matte-${hex("d", 20)}.mov`), put("vision", "notes.txt"),
      put("models", "u2netp", "u2netp.onnx"), put("proxies", hex("a", 40) + ".mp4"), put("font-families.json"), put("held", `${process.pid}.json`), put("helper-runs", "vision-999999-AbCdEf", "helper.py")];
    const elsewhere = join(tmp, "shared-elsewhere"), linked = join(SU, "luts", hex("9", 64) + ".cube");
    mkdirSync(elsewhere); writeFileSync(join(elsewhere, "theirs.txt"), "mine"); symlinkSync(elsewhere, linked, "junction");
    const project = tree(P), all = () => goes.every((f) => existsSync(f)) && stays.every((f) => existsSync(f));
    const i: any = (await api.cache.info(P)).shared;
    check("cache info counts the LUTs and analyses AgentCut made, and says a cleanup may remove them", i.luts.files === 3 && i.analyses.files === 2 && i.luts.removable === true && i.analyses.removable === true && i.models.removable === false, i);
    const plain: any = [await api.cache.prune(P, { dryRun: true }), await api.cache.prune(P, { maxMb: 0, dryRun: true })];
    check("  a plain cleanup, max_mb 0 too, names none of them", plain.every((r: any) => !r.files.some((f: string) => f.includes("uc-shared"))) && all(), plain.map((r: any) => r.files));
    const refused = [await shared({ maxMb: 0 }), await shared({ olderThan: "1d" }), await shared({ maxMb: 0, dryRun: true })].map((r) => r.code);
    const cliRefused = runCli(["cache", "prune", "--area", "shared", "--max-mb", "0", "-p", P], { author: undefined }).json?.error;
    check("  max_mb and older_than are refused (bad_value), nothing removed", refused.every((c) => c === "bad_value") && /pruned whole/.test(cliRefused?.message ?? "") && all(), { refused, cliRefused });
    const dry = await shared({ dryRun: true }), held0 = tree(SU);
    check("  a dry run names every generated LUT and analysis, and removes nothing", dry.dry_run === true && JSON.stringify([...(dry.files ?? [])].sort()) === JSON.stringify([...goes].sort()) && dry.removed.files === goes.length && all() && tree(SU) === held0, dry);
    const run: any = runCli(["cache", "prune", "--area", "shared", "-p", P], { author: undefined }).json;
    check("  the cleanup, by the CLI, removes the same files; models, proxies, fonts, other names, links and what a live process is writing stay",
      run?.ok && JSON.stringify(run.files) === JSON.stringify(dry.files) && JSON.stringify(run.removed) === JSON.stringify(dry.removed) && JSON.stringify(run.left) === JSON.stringify(dry.left) && !run.held.length && !run.in_use.length
      && goes.every((f) => !existsSync(f)) && stays.every((f) => existsSync(f)) && readdirSync(elsewhere).join() === "theirs.txt" && existsSync(join(linked, "theirs.txt")), { run, gone: stays.filter((f) => !existsSync(f)) });
    check("  no project file changes", tree(P) === project);
    check("  with nothing left to remove it says so", (({ removed, files }) => removed?.files === 0 && files?.length === 0)(await shared()), await shared());
    for (const name of ["luts", "vision"]) { // a folder that is a link: refused before anything goes, in the other folder too
      const LU = join(tmp, `uc-linked-${name}`), there = join(tmp, `linked-${name}`), file = name === "luts" ? hex("a", 64) + ".cube" : `subject-${hex("d", 20)}.json`, other = name === "luts" ? join(LU, "vision", `subject-${hex("d", 20)}.json`) : join(LU, "luts", hex("a", 64) + ".cube");
      mkdirSync(LU, { mode: 0o700 }); mkdirSync(there); writeFileSync(join(there, file), "theirs"); symlinkSync(there, join(LU, name), "junction");
      mkdirSync(join(other, "..")); writeFileSync(other, "x");
      process.env.AGENTCUT_CACHE = LU;
      const codes = [(await shared()).code, (await shared({ dryRun: true })).code], li: any = (await api.cache.info(P)).shared[name === "luts" ? "luts" : "analyses"];
      process.env.AGENTCUT_CACHE = SU;
      check(`  a linked ${name} folder is refused (unsafe_cache_dir), and cache info says so; nothing is removed`, codes.every((c) => c === "unsafe_cache_dir") && li.removable === false && li.refused?.code === "unsafe_cache_dir"
        && existsSync(join(there, file)) && existsSync(other), { codes, li });
    }
  } finally { process.env.AGENTCUT_CACHE = was; }
}

console.log("a LUT is held by what reads it");
{
  const { FrameSource } = await import("../src/media.ts"), { heldFiles } = await import("../src/holds.ts"), { lutSha } = await import("../src/hdr-lut.ts"), { proxyBuilding, stopProxyBuild } = await import("../src/proxy.ts"), { realpathSync } = await import("node:fs");
  const LU = join(tmp, "uc-luts"), dir = join(tmp, "hdr"), was = process.env.AGENTCUT_CACHE, lutOf = (kind: string) => join(LU, "luts", `${lutSha(kind + "+2020")}.cube`), PQ = lutOf("pq"), HLG = lutOf("hlg");
  mkdirSync(LU, { mode: 0o700 }); mkdirSync(dir);
  const clip = (name: string, trc: string, size: string) => { const f = join(dir, name);
    ff("-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=0.4,format=yuv422p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=${trc}`, "-c:v", "prores_ks", "-profile:v", "0", f); return f; };
  const pq = clip("pq.mov", "smpte2084", "160x90"), hlg = clip("hlg.mov", "arib-std-b67", "160x90"), big = clip("big.mov", "smpte2084", "1920x1080"), broken = join(dir, "broken.mov");
  writeFileSync(broken, Buffer.alloc(5000, 1));
  /** a source of `path` read as `like` was probed */
  const source = async (path: string, o: Record<string, unknown> = {}, like = path) => { const f: any = await api.probe(like);
    return new FrameSource({ path, kind: "video", srcW: f.width, srcH: f.height, srcFps: f.fps, rate: 30, fit: "fill", box: [64, 36], srcDuration: f.video_duration ?? f.duration, codec: f.codec, facts: f, ...o } as any); };
  const picture = async (path: string, u: number) => { const s = await source(path); try { return Buffer.from(await s.readAt(u)); } finally { await s.close(); } };
  /** run(cut) calls cut while its reader still needs `lut`: this process and another clean the shared area. as: how it is to end */
  const row = async (name: string, lut: string, run: (cut: () => void) => Promise<any>, as: (got: { r?: any; e?: string }) => unknown) => {
    let seen: any;
    const got = await ended(run(() => {
      const here = shared(), other: any = runCli(["cache", "prune", "--area", "shared", "-p", P], { author: undefined }).json;
      seen = { here, other: other?.held ?? other?.error?.code, still: existsSync(lut) };
    }));
    if (seen) { const r = await seen.here; seen.here = r.held ?? r.code; }
    check(`${name}: a cleanup of the shared area by this process and one by another leave its LUT, listed in held`, seen?.still && [seen.here, seen.other].every((h) => Array.isArray(h) && h.includes(lut)), seen);
    check("  it ends as it would undisturbed", as(got), got);
    const left = existsSync(lut) && heldFiles().has(realpathSync(lut)), after = await shared();
    check("  once it has ended nothing holds the LUT: the next cleanup removes it", !left && !!after.files?.includes(lut) && !existsSync(lut), { left, after });
  };
  process.env.AGENTCUT_CACHE = LU;
  try {
    for (const [kind, path, lut] of [["PQ", pq, PQ], ["HLG", hlg, HLG]] as const) {
      const before = await picture(path, 0.1), gone = await shared(), missing = !existsSync(lut), after = await picture(path, 0.1);
      check(`${kind}: after a cleanup took the LUT, the same process writes it again and draws the same picture`, !!gone.files?.includes(lut) && missing && existsSync(lut) && after.equals(before), { gone, missing });
    }
    const start = await picture(pq, 0);
    await row("a source opened on a PQ clip that seeks back after the cleanup", PQ, async (cut) => { const s = await source(pq); try { await s.readAt(0.3); cut(); return Buffer.from(await s.readAt(0)); } finally { await s.close(); } }, (g) => g.r?.equals(start));
    await row("a source opened on an HLG clip, before its first read", HLG, async (cut) => { const s = await source(hlg); try { cut(); return (await s.readAt(0)).length; } finally { await s.close(); } }, (g) => g.r === 64 * 36 * 4);
    await row("a source whose read fails", PQ, async (cut) => { const s = await source(broken, {}, pq); try { cut(); return await s.readAt(0); } finally { await s.close(); } }, (g) => g.e?.includes("decode failed"));
    await row("a source closed during a read, until its ffmpeg has exited", PQ, async (cut) => { const s = await source(pq), reading = s.readAt(0.3).then(() => "read", () => "stopped"), closing = s.close(); cut(); await closing; void s.close(); return reading; }, (g) => g.r === "stopped");
    { // two readers of one LUT: the first to close lets go of its own hold only
      const a = await source(pq), b = await source(pq);
      await a.close(); await a.close();
      const one = await shared(), still = existsSync(PQ);
      await b.close();
      check("a source that closes, twice even, leaves another reader's hold on the same LUT", still && !!one.held?.includes(PQ) && !!(await shared()).files?.includes(PQ), one);
    }
    const refused = await source(pq, { filters: [{ type: "no-such-filter" }] }).then(() => "opened", (e) => e.code), free = await shared();
    check("a source refused when it is opened holds no LUT", refused === "bad_filter" && !!free.files?.includes(PQ), { refused, free });

    const build = async (path = big) => { const s = await source(path, { interactive: true }, big); await s.close(); await proxyBuilding(); return readdirSync(join(LU, "proxies")).filter((n) => n.endsWith(".mp4")).length; };
    await row("a proxy build that is stopped", PQ, (cut) => gated("proxies", () => { cut(); void stopProxyBuild(); }, build), (g) => g.r === 0);
    await row("a proxy build that fails", PQ, (cut) => gated("proxies", cut, () => build(broken)), (g) => g.r === 0);
    await row("a proxy build", PQ, (cut) => gated("proxies", cut, build), (g) => g.r === 1);
    const quick = await source(big, { interactive: true }), with0 = await shared(), drawn = await quick.readAt(0).then((b) => b.length, String);
    await quick.close();
    check("  a source that reads the finished proxy holds no LUT, and draws without it", !!with0.files?.includes(PQ) && !with0.held?.length && drawn === 64 * 36 * 4 && !existsSync(PQ), { with0, drawn });

    const M = join(tmp, "hdr-moments"), damaged = join(dir, "damaged.mov");
    writeFileSync(damaged, readFileSync(hlg));
    api.create(M, { width: 320, height: 180, fps: 30 });
    await applyLatest(M, [{ op: "import_media", path: hlg, id: "good" }, { op: "import_media", path: damaged, id: "damaged" }]);
    writeFileSync(damaged, Buffer.alloc(5000, 1));
    const ctl = new AbortController(), index = (asset: string, signal?: AbortSignal) => api.moments.index(M, { assets: [asset], signal });
    await row("a moment scan that is cancelled", HLG, (cut) => gated("scdet", () => { cut(); ctl.abort(new Error("cancelled here")); }, () => index("good", ctl.signal)), (g) => g.e === "cancelled here");
    await row("a moment scan that fails", HLG, (cut) => gated("scdet", cut, () => index("damaged")), (g) => g.r?.failed.length === 1 && !g.r.indexed.length);
    await row("a moment scan", HLG, (cut) => gated("scdet", cut, () => index("good")), (g) => g.r?.indexed.join() === "good" && !g.r.failed.length);
  } finally { process.env.AGENTCUT_CACHE = was; }

  { // another process's cleanup between the look at the LUT and the hold: a holds.ts whose holdFile finds the file removed stands in for it
    const src = (f: string) => JSON.stringify(resolve(import.meta.dir, "../src", f));
    // the user cache is reached through a link, as holds are matched by real path
    const via = join(tmp, "uc-luts-link");
    symlinkSync(LU, via, "junction");
    const r = spawnSync(process.execPath, ["--no-install", "-e", `const fs = await import("node:fs"), text = fs.readFileSync(${src("holds.ts")}, "utf8").replace("export function holdFile(file: string) {", "export function holdFile(file: string) { rmSync(file, { force: true });");
Bun.plugin({ name: "holds", setup(b) { b.onLoad({ filter: /[\\\\/]src[\\\\/]holds\\.ts$/ }, () => ({ contents: text, loader: "ts" })); } });
const { holdLut, lutText } = await import(${src("hdr-lut.ts")}), { heldFiles } = await import(${src("holds.ts")}), file = holdLut("hlg+2020");
console.log(fs.readFileSync(file, "utf8") === lutText("hlg+2020"), heldFiles().has(fs.realpathSync(file)));`], { encoding: "utf8", env: { ...process.env, AGENTCUT_CACHE: via } });
    check("a LUT removed between the look and the hold is written again before it is read, and is held", r.stdout.trim() === "true true", { out: r.stdout, err: r.stderr.slice(-400) });
  }
}

console.log("a large project is pointed out");
{
  const L = join(tmp, "large"), GB = 1 << 30;
  api.create(L, { width: 320, height: 180, fps: 24 });
  /** a file of `bytes` that takes no room on the disk (NTFS: only once it is marked sparse) */
  const sparse = (f: string, bytes: number) => {
    mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "");
    if (process.platform === "win32") { const r = spawnSync("fsutil", ["sparse", "setflag", f], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`fsutil: ${r.stdout}${r.stderr}`); }
    truncateSync(f, bytes);
  };
  const a = join(L, ".agentcut", "cache", "matte-0123456789abcdef0123.mov"), b = join(L, "previews", "big.jpg");
  sparse(a, 4 * GB); sparse(b, GB);
  const at: any = await api.cache.info(L);
  sparse(b, GB + 1);
  const over: any = await api.cache.info(L), kept = existsSync(a) && existsSync(b);
  check("cache info has no warning at 5 GB of generated files, cache and previews together", at.total.mb === 5120 && at.warnings === undefined, at.warnings);
  check("  one byte more: one warning that names the size and the command that frees space; nothing is removed", over.warnings?.length === 1 && /5\.0 GB/.test(over.warnings[0]) && /agentcut cache prune/.test(over.warnings[0]) && kept, over.warnings);
  await api.cache.prune(L);
  check("  after that command it is gone", (await api.cache.info(L) as any).warnings === undefined && !existsSync(a) && !existsSync(b));
}

{ // one build of a proxy at a time across processes, and no cleanup through a linked proxies folder
  const LC = join(tmp, "uc-lock"), ffDir = join(tmp, "fake-ff"), runs = join(tmp, "ff.runs"), source = join(tmp, "big.mp4");
  mkdirSync(LC, { mode: 0o700 }); mkdirSync(ffDir); writeFileSync(source, Buffer.alloc(10000));
  writeFake(fakePath(join(ffDir, "ffmpeg")), `const fs = await import("node:fs"); fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");
await new Promise((r) => setTimeout(r, 1500)); fs.writeFileSync(process.argv.at(-1), "proxy");`);
  const build = () => new Promise<number | null>((ok) => spawn(process.execPath, ["--no-install", "-e", `const x = await import(${JSON.stringify(resolve(import.meta.dir, "../src/proxy.ts"))});
x.proxyFor({ path: ${JSON.stringify(source)}, w: 3840, h: 2160, seconds: 10, matrix: "bt709", version: "v", hw: () => Promise.resolve(false) }); await x.proxyBuilding();`],
    { env: { ...process.env, AGENTCUT_CACHE: LC, PATH: ffDir + delimiter + process.env.PATH }, stdio: "inherit" }).once("exit", ok));
  const count = () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0);
  await Promise.all([build(), build()]);
  const built = readdirSync(join(LC, "proxies"));
  check("proxies: two processes asking for the proxy of one source at once build it once", count() === 1 && built.length === 1 && /^[0-9a-f]{40}\.mp4$/.test(built[0]), { runs: count(), built });
  rmSync(join(LC, "proxies", built[0])); writeFileSync(join(LC, "proxies", built[0] + ".lock"), "999999"); // the build lock of a process that was killed
  await build();
  check("  the build lock of a process that is gone is taken over: the next read builds it", count() === 2 && existsSync(join(LC, "proxies", built[0])) && !existsSync(join(LC, "proxies", built[0] + ".lock")), { runs: count(), now: readdirSync(join(LC, "proxies")) });
  const SC = join(tmp, "uc-link"), elsewhere = join(tmp, "elsewhere"), victim = join(elsewhere, "a".repeat(40) + ".mp4");
  mkdirSync(SC, { mode: 0o700 }); mkdirSync(elsewhere); writeFileSync(victim, "not AgentCut's"); symlinkSync(elsewhere, join(SC, "proxies"), "junction");
  const was = process.env.AGENTCUT_CACHE;
  process.env.AGENTCUT_CACHE = SC;
  const linked: any = await (async () => { try { return await api.cache.prune(P, { area: "proxies" }); } catch (e) { return e; } })();
  process.env.AGENTCUT_CACHE = was;
  check("  a proxies folder that is a link is refused (unsafe_cache_dir): nothing where it points is removed", linked?.code === "unsafe_cache_dir" && existsSync(victim), { linked: linked?.code ?? linked, victim: existsSync(victim) });
  process.env.AGENTCUT_CACHE = SC;
  const linkedInfo: any = await (async () => { try { return (await api.cache.info(P)).shared.proxies; } catch (e: any) { return { threw: e?.code ?? String(e) }; } })();
  process.env.AGENTCUT_CACHE = was;
  check("  cache info with a linked proxies folder answers, and names the area as refused (not removable)",
    !linkedInfo.threw && linkedInfo.refused?.code === "unsafe_cache_dir" && linkedInfo.removable === false, linkedInfo);
  const before = count();
  const said = await new Promise<string>((ok) => { let err = ""; const c = spawn(process.execPath, ["--no-install", "-e", `const x = await import(${JSON.stringify(resolve(import.meta.dir, "../src/proxy.ts"))});
x.proxyFor({ path: ${JSON.stringify(source)}, w: 3840, h: 2160, seconds: 10, matrix: "bt709", version: "v2", hw: () => Promise.resolve(false) }); await x.proxyBuilding();`],
    { env: { ...process.env, AGENTCUT_CACHE: SC, PATH: ffDir + delimiter + process.env.PATH }, stdio: ["ignore", "ignore", "pipe"] }); c.stderr!.on("data", (d) => { err += d; }); c.once("exit", () => ok(err)); });
  check("  a proxy build with a linked proxies folder makes none and says why on stderr; nothing where it points changes",
    count() === before && /proxies/.test(said) && /unsafe_cache_dir|link/.test(said) && readdirSync(elsewhere).join() === basename(victim), { said, runs: count() - before, there: readdirSync(elsewhere) });
  rmSync(join(SC, "proxies")); symlinkSync(join(tmp, "unplugged"), join(SC, "proxies"), "junction");
  process.env.AGENTCUT_CACHE = SC;
  const dangling: any = await (async () => { try { return (await api.cache.info(P)).shared.proxies; } catch (e: any) { return { threw: e?.code ?? String(e) }; } })();
  process.env.AGENTCUT_CACHE = was;
  check("  a link to a folder that is not there (a disk unplugged) is refused the same way, not taken for no folder", dangling.refused?.code === "unsafe_cache_dir" && dangling.removable === false, dangling);
  // a build left to a live process ends at once: it must not leave this process thinking it still builds
  const QC = join(tmp, "uc-busy"), other = join(tmp, "big2.mp4");
  mkdirSync(QC, { mode: 0o700 }); writeFileSync(other, Buffer.alloc(12000));
  await new Promise((ok) => spawn(process.execPath, ["--no-install", "-e", `const x = await import(${JSON.stringify(resolve(import.meta.dir, "../src/proxy.ts"))}), fs = await import("node:fs");
const ask = async (path) => { x.proxyFor({ path, w: 3840, h: 2160, seconds: 10, matrix: "bt709", version: "v", hw: () => Promise.resolve(false) }); await x.proxyBuilding(); };
const dir = ${JSON.stringify(join(QC, "proxies"))}; await ask(${JSON.stringify(source)});
const [a] = fs.readdirSync(dir); fs.rmSync(dir + "/" + a); fs.writeFileSync(dir + "/" + a + ".lock", "${process.pid}");
await ask(${JSON.stringify(source)}); await ask(${JSON.stringify(other)});`],
    { env: { ...process.env, AGENTCUT_CACHE: QC, PATH: ffDir + delimiter + process.env.PATH }, stdio: "inherit" }).once("exit", ok));
  const left = readdirSync(join(QC, "proxies"));
  check("  a proxy another live process builds is left to it, and this process still builds the next source's", left.filter((n) => n.endsWith(".mp4")).length === 1 && left.filter((n) => n.endsWith(".lock")).length === 1, left);
}

{ // the vision helper's run dirs of processes that are gone (SIGKILL skips their cleanup): counted, and removed by the next cleanup
  const runs = join(UC, "helper-runs"), dead = join(runs, "vision-999999-AbCdEf"), mine = join(runs, `vision-${process.pid}-GhIjKl`), other = join(runs, "notes");
  for (const d of [dead, mine, other]) mkdirSync(d, { recursive: true, mode: 0o700 });
  writeFileSync(join(dead, "helper.py"), "x".repeat(500));
  const seen: any = (await api.cache.info(P)).shared.helper_runs;
  await api.cache.prune(P, { dryRun: true });
  const keptByDry = existsSync(dead), pr: any = await api.cache.prune(P, {});
  check("helper run dirs a gone process left are counted in cache info, kept by a dry run, and removed by a cleanup; a live process's and other names stay",
    seen?.dirs === 1 && seen?.files === 1 && keptByDry && pr.swept.files >= 1 && !existsSync(dead) && existsSync(mine) && existsSync(other), { seen, keptByDry, swept: pr.swept, dead: existsSync(dead), mine: existsSync(mine), other: existsSync(other) });
  rmSync(mine, { recursive: true }); rmSync(other, { recursive: true });
}

{ // storage is told what the timeline uses: it does not replay vision ops or read prepare's state to find out
  const deps = new Bun.Transpiler({ loader: "ts" }).scan(readFileSync(resolve(import.meta.dir, "../src/cache.ts"), "utf8")).imports.map((i) => i.path);
  check("cache.ts imports neither prepare.ts nor ops-vision.ts (the referenced files are passed in)", !deps.includes("./prepare.ts") && !deps.includes("./ops-vision.ts"), deps);
}

// ---------------------------------------------------------------- changed and missing files
console.log("changed and missing files");
await api.prepare(P);
const mOld = readdirSync(cache).find((n) => n.startsWith("matte-"))!;
ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=3", "-vf", "negate", "-pix_fmt", "yuv420p", join(P, "media", "a.mp4"));
const ch1: any = await api.cache.info(P);
check("a source changed in place: its old matte is no longer used (reclaimable), and a picture asks for prepare", ch1.cache.kinds.matte.referenced === 0 && ch1.reclaimable.files >= 1
  && (await api.frameImage(P, 0.5).catch((e) => e)).code === "not_prepared", ch1.cache.kinds);
await api.prepare(P);
check("  prepare makes the new one beside it; a cleanup then takes only the old one", readdirSync(cache).filter((n) => n.startsWith("matte-")).length === 2
  && (await api.cache.prune(P), readdirSync(cache).filter((n) => n.startsWith("matte-")).length === 1 && !existsSync(join(cache, mOld))));
writeFileSync(join(pv, "gone-soon.jpg"), "x");
const racing = await api.cache.prune(P, { dryRun: true });
rmSync(join(pv, "gone-soon.jpg"));
const after: any = await api.cache.prune(P);
check("a file removed between the preview and the cleanup is skipped, not an error", racing.files.includes("previews/gone-soon.jpg") && !after.files.includes("previews/gone-soon.jpg"));

// ---------------------------------------------------------------- no full scans on the edit path, bounded sessions
console.log("bounded long sessions");
{
  const many = join(pv, "many");
  mkdirSync(many);
  for (let i = 0; i < 20000; i++) writeFileSync(join(many, `f${i}.jpg`), "x");
  const { capPreviews } = await import("../src/cache.ts");
  capPreviews(p, join(pv, "seed.jpg")); // the first write after start counts the folder once
  const ms: number[] = [];
  for (let i = 0; i < 30; i++) { const f = join(pv, `w${i}.jpg`); writeFileSync(f, "y"); const a = performance.now(); capPreviews(p, f); ms.push(performance.now() - a); }
  ms.sort((a, b) => a - b);
  check("the previews cap after a write does not walk previews/ while it is under budget (20000 files: median under 1 ms, n=30)", ms[15] < 1, { median: ms[15], p95: ms[28] });
  rmSync(many, { recursive: true });
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.05";
  for (let i = 0; i < 40; i++) { const f = join(pv, `big${i}.bin`); writeFileSync(f, Buffer.alloc(4000)); capPreviews(p, f); }
  const left = readdirSync(pv, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).reduce((n, d) => n + statSync(join(d.parentPath, d.name)).size, 0);
  delete process.env.AGENTCUT_PREVIEWS_MAX_MB;
  check("  and still caps it: a session writing past the budget stays under it", left <= 0.05 * (1 << 20), { left });
  const rss0 = process.memoryUsage().rss;
  for (let i = 0; i < 150; i++) await api.frame(P, (i % 30) / 10, { scale: 0.25 });
  const grown = (process.memoryUsage().rss - rss0) / (1 << 20);
  check("  150 previews in one process: the memory it keeps grows by less than 64 MB", grown < 64, { grown });
}

{ // the words of a file the project uses are not previews: one preview larger than the whole budget takes every other preview, never them
  const { capPreviews } = await import("../src/cache.ts"), { transcriptFile, readWords } = await import("../src/catalog.ts");
  const used = p.abs(Object.values(p.load().assets).find((a: any) => a.kind === "video" || a.kind === "audio")!.path), tf = transcriptFile(P, used);
  mkdirSync(join(tf, ".."), { recursive: true });
  writeFileSync(tf, JSON.stringify({ engine: "whisper", model: null, language: "en", words: [{ text: "hi", start: 0, end: 0.4 }] })); utimesSync(tf, 1000, 1000);
  const old = join(pv, "old-frame.jpg"), fresh = join(pv, "fresh-frame.jpg");
  writeFileSync(old, Buffer.alloc(30000)); utimesSync(old, 2000, 2000);
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.02";
  writeFileSync(fresh, Buffer.alloc(30000));
  try { capPreviews(p, fresh); } finally { delete process.env.AGENTCUT_PREVIEWS_MAX_MB; }
  check("the words of a file the project uses survive one preview larger than the whole previews budget, which takes the old frame",
    !!readWords(P, used) && !existsSync(old) && existsSync(fresh), { words: !!readWords(P, used), old: existsSync(old) });
  const kind = (await api.cache.info(P)).cache.kinds.words;
  check("  they are listed in the project cache, referenced", kind?.referenced === 1 && kind.stale === 0, kind);
  rmSync(tf, { force: true }); rmSync(fresh, { force: true });
}

// ---------------------------------------------------------------- transcripts and moment catalogs, media present and away
console.log("transcripts and moment catalogs");
{
  const { catalogFile, readCatalog, readWords, transcriptFile } = await import("../src/catalog.ts");
  const Q = join(tmp, "words"), drive = join(tmp, "drive"), away = join(tmp, "drive-away"), talk = join(drive, "talk.wav"), runs = join(tmp, "asr.runs"), bin = join(tmp, "asr-bin"), model = join(tmp, "asr.bin");
  const was = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  mkdirSync(drive); writeFileSync(model, "");
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", talk);
  fakeBin(bin, "whisper-cli", `${ARGS}fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");
if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify('{"result":{"language":"en"},"transcription":[{"text":" Hi","offsets":{"from":200,"to":500}}]}')});`);
  const ran = () => readFileSync(runs, "utf8").trim().split("\n").length;
  const engine = () => { process.env.PATH = `${bin}${delimiter}${was.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = model; };
  engine();
  try {
    api.create(Q, { width: 320, height: 180, fps: 24 });
    await applyLatest(Q, [{ op: "import_media", path: talk, id: "talk" }]);
    await api.moments.index(Q, { words: true });
    const own = [transcriptFile(Q, talk), catalogFile(Q, talk)], names = own.map((f) => rel(Q, f)), qc = join(Q, ".agentcut", "cache");
    const orphans = ["words-0123456789abcdef01234567.json", "moments-0123456789abcdef0123.json"].map((n) => join(qc, n));
    const plant = () => orphans.forEach((f) => writeFileSync(f, "{}"));
    // what info promises, what a dry run chooses and what the cleanup then removes
    const clean = async () => {
      const i: any = await api.cache.info(Q), d: any = await api.cache.prune(Q, { dryRun: true }), r: any = await api.cache.prune(Q);
      return { i, d, r, same: JSON.stringify(d.files) === JSON.stringify(r.files) && i.reclaimable.files === r.removed.files };
    };
    const counts = (i: any) => JSON.stringify(["words", "moments"].map((k) => { const x = i.cache.kinds[k]; return x ? [x.files, x.referenced, x.stale] : null; }));

    const here = await clean();
    check("a plain cleanup keeps the transcript and the moment catalog of a file the timeline names", own.every((f) => existsSync(f)) && !here.r.files.length && here.same, here.r);
    check("  cache info counts both as referenced", counts(here.i) === "[[1,1,0],[1,1,0]]", here.i.cache.kinds);

    await api.moments.index(Q, { words: true }); // made again if that cleanup took them: the rows below stand on their own
    const before = ran();
    plant(); renameSync(drive, away); // its folder: renaming the file itself changes its ctime, so its version
    const gone = await clean();
    check("with the media away no transcript or catalog can be matched to a file: a cleanup keeps them all", [...own, ...orphans].every((f) => existsSync(f)) && !gone.r.files.length && gone.same, gone.r);
    check("  they count as referenced, not stale", counts(gone.i) === "[[2,2,0],[2,2,0]]", gone.i.cache.kinds);
    renameSync(away, drive);
    const back = await api.moments.index(Q, { words: true });
    check("  the media back: both are used again, with no engine run and nothing indexed again", ran() === before && back.already.join() === "talk" && !back.indexed.length && back.words.kept.join() === "talk", { runs: ran() - before, back });

    plant();
    const all = await clean();
    check("with every file readable, a transcript and a catalog of no current file go, and only they", orphans.every((f) => !existsSync(f)) && own.every((f) => existsSync(f)) && all.r.removed_stale === 2 && all.r.files.length === 2 && all.same, all.r);

    await api.moments.index(Q, { words: true });
    mkdirSync(join(tmp, "no-engine")); process.env.PATH = join(tmp, "no-engine"); delete process.env.AGENTCUT_WHISPER_MODEL;
    const words = readWords(Q, talk);
    engine();
    check("with no transcription engine the saved words are still read", words?.words.length === 1 && words.words[0].text === "Hi", words);

    plant();
    const d0: any = await api.cache.prune(Q, { maxMb: 0, dryRun: true }), r0: any = await api.cache.prune(Q, { maxMb: 0 });
    check("max_mb 0 takes them too, after the stale ones; the hint says what makes them again, which is not prepare", JSON.stringify(d0.files) === JSON.stringify(r0.files) && r0.removed_referenced === 2
      && names.every((n) => r0.files.indexOf(n) >= 2) && !readWords(Q, talk) && !readCatalog(Q, talk) && [d0, r0].every((r) => /index_moments/.test(r.hint) && /transcri/.test(r.hint) && !/prepare/.test(r.hint)), { d0, r0 });
  } finally { process.env.PATH = was.PATH; if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model; }
}

{ // a temp folder in the OS tmpdir carries its pid, and the next one of its kind removes those of processes that are gone (SIGKILL skips their cleanup)
  const T = join(tmp, "os-tmp"), VARS = ["TMPDIR", "TEMP", "TMP"], was = VARS.map((k) => process.env[k]); // Windows reads TEMP and TMP
  const setTmp = () => VARS.forEach((k) => { process.env[k] = T; }), resetTmp = () => VARS.forEach((k, i) => { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; });
  mkdirSync(T);
  const dead = join(T, "agentcut-audio-999999-AbCdEf"), live = join(T, `agentcut-audio-${process.pid}-GhIjKl`), old = join(T, "agentcut-audio-MnOpQr");
  for (const d of [dead, live, old]) { mkdirSync(d); writeFileSync(join(d, "a.wav"), "x"); }
  const tone = join(tmp, "os-tmp-tone.wav");
  ff("-f", "lavfi", "-i", "sine=duration=1", tone);
  setTmp();
  try { await api.audioCheck(undefined, { source: tone, out: join(tmp, "os-tmp-check.png") }); } finally { resetTmp(); }
  check("an OS temp folder of a gone process is removed by the next of its kind; a live process's and one with no pid stay; the new one is removed after its run",
    !existsSync(dead) && existsSync(live) && existsSync(old) && readdirSync(T).length === 2, readdirSync(T));
  { // one it cannot remove (POSIX: a read-only folder inside; Windows: a file held open in it) does not stop the sweep of the others
    const stuck = join(T, "agentcut-audio-999998-StUcKk"), next = join(T, "agentcut-audio-999999-NeXtXx"), pinned = join(stuck, "ro", "f");
    mkdirSync(join(stuck, "ro"), { recursive: true }); writeFileSync(pinned, "x");
    const win = process.platform === "win32", fd = win ? openSync(pinned, "r") : -1;
    if (!win) chmodSync(join(stuck, "ro"), 0o500);
    mkdirSync(next); writeFileSync(join(next, "f"), "x");
    const { osTemp } = await import("../src/safe-write.ts");
    setTmp();
    let made = "";
    try { made = osTemp("audio"); } finally { resetTmp(); if (win) closeSync(fd); else chmodSync(join(stuck, "ro"), 0o700); }
    check("  a dead folder that cannot be removed is passed over: the sweep goes on to the next", !existsSync(next) && existsSync(made), readdirSync(T));
    rmSync(stuck, { recursive: true, force: true }); rmSync(made, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- the user cache is read when it is used
console.log("the user cache is read when it is used");
{
  const A = join(tmp, "uc-a"), B = join(tmp, "uc-b");
  mkdirSync(A, { mode: 0o700 }); mkdirSync(B, { mode: 0o700 });
  const js = `process.env.AGENTCUT_CACHE = ${JSON.stringify(A)};
const fonts = await import(${JSON.stringify(resolve(import.meta.dir, "../src/fonts.ts"))});
process.env.AGENTCUT_CACHE = ${JSON.stringify(B)};
await (await import(${JSON.stringify(resolve(import.meta.dir, "../src/canvas.ts"))})).loadCanvas();
fonts.fontsKnown();`;
  const r = spawnSync(process.execPath, ["--no-install", "-e", js], { encoding: "utf8" });
  check("the font list is written to the user cache named when it is written, not the one named when fonts.ts was loaded",
    r.status === 0 && existsSync(join(B, "font-families.json")) && !existsSync(join(A, "font-families.json")), { status: r.status, stderr: r.stderr.slice(-300) });
}

// ---------------------------------------------------------------- a volume mounted again
console.log("another device number");
{ // the system may number a removable or network volume anew each time it is mounted: the files on it have not changed. Stood in for by a process whose stats all say another device
  const { catalogName, transcriptName } = await import("../src/preview-names.ts");
  const D = join(tmp, "remount"), dc = join(D, ".agentcut", "cache"), still = join(D, "media", "still.png");
  api.create(D, { width: 320, height: 180, fps: 24 });
  ff("-f", "lavfi", "-i", "color=c=red:s=160x90", "-frames:v", "1", still);
  await applyLatest(D, [{ op: "add_clip", track: "main", src: still, id: "s", duration: 1, fit: "contain" }]); // drawn by the compositor: the black-frame scan keeps a memo of it
  await api.review(D);
  mkdirSync(dc, { recursive: true });
  const saved = [transcriptName(still), catalogName(still)];
  for (const n of saved) writeFileSync(join(dc, n), "{}");
  const memos = () => readdirSync(dc).filter((n) => n.startsWith("dark-")).sort(), before = memos(), dev = statSync(still).dev;
  const preload = join(tmp, "other-device.cjs");
  writeFileSync(preload, `const fs = require("node:fs");
for (const name of ["statSync", "lstatSync", "fstatSync"]) {
  const real = fs[name];
  fs[name] = (...a) => { const st = real(...a); if (st) st.dev += typeof st.dev === "bigint" ? 1n : 1; return st; };
}`);
  const src = (f: string) => JSON.stringify(resolve(import.meta.dir, f));
  const r = spawnSync(process.execPath, ["--no-install", "--preload", preload, "-e", `const { statSync } = await import("node:fs");
const api = await import(${src("./author-api.ts")}), { catalogName, transcriptName } = await import(${src("../src/preview-names.ts")});
const info = await api.cache.info(${JSON.stringify(D)}), dry = await api.cache.prune(${JSON.stringify(D)}, { dryRun: true });
await api.review(${JSON.stringify(D)});
console.log(JSON.stringify({ dev: statSync(${JSON.stringify(still)}).dev, names: [transcriptName(${JSON.stringify(still)}), catalogName(${JSON.stringify(still)})], kinds: info.cache.kinds, removes: dry.files }));`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  const got = JSON.parse(r.stdout);
  check("a transcript and a moment catalog keep their names under another device number", got.dev !== dev && JSON.stringify(got.names) === JSON.stringify(saved), { dev, got, saved });
  check("  they stay referenced, and a plain prune would not remove them", got.kinds.words.referenced === 1 && got.kinds.words.stale === 0 && got.kinds.moments.referenced === 1 && got.kinds.moments.stale === 0
    && !got.removes.some((f: string) => saved.some((n) => f.endsWith(n))), got);
  check("  the black-frame scan finds its memo again", before.length > 0 && JSON.stringify(memos()) === JSON.stringify(before), { before, after: memos() });
}

// ---------------------------------------------------------------- CLI
console.log("a folder another process makes while it is looked at");
{
  // plainArea looks twice (realpath, then the entry itself): what another process puts there between the two is judged as what it is
  const area = join(tmp, "uc-made"), outside = join(tmp, "made-outside"), script = join(tmp, "made.ts");
  mkdirSync(area); mkdirSync(outside);
  writeFileSync(script, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), real = { ...fs };
let make;
const looked = (p) => { try { return real.realpathSync(p); } catch (e) { make?.(String(p)); throw e; } };
fs.realpathSync = Object.assign(looked, { native: real.realpathSync.native });
const { plainArea } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/safe-write.ts"))});
const area = ${JSON.stringify(area)}, outside = ${JSON.stringify(outside)}, res = {};
for (const [name, put] of [["folder", (d) => real.mkdirSync(d)], ["link", (d) => real.symlinkSync(outside, d, "junction")],
  ["dangling", (d) => real.symlinkSync(outside + "-gone", d, "junction")]]) {
  const dir = area + "/" + name;
  let made = 0;
  make = (p) => { if (p === dir && !made++) put(dir); };
  try { res[name] = { made, got: plainArea(area, dir) === real.realpathSync(dir) ? "plain" : "other" }; }
  catch (e) { res[name] = { got: e.code }; }
  res[name].made = made;
}
console.log(JSON.stringify(res));`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8" });
  let j: any = {};
  try { j = JSON.parse(r.stdout); } catch { j = { status: r.status, err: r.stderr.slice(-800) }; }
  check("  a folder made between the two looks is a plain folder", j.folder?.made >= 1 && j.folder.got === "plain", j.folder ?? j);
  check("  a link put there then is still refused, to a folder or to none", [j.link, j.dangling].every((x) => x?.made >= 1 && x.got === "unsafe_cache_dir"), j);
}

console.log("CLI");
const env = { AGENTCUT_CACHE: UC, AGENTCUT_UV: fake };
const ci = runCli(["cache", "info", "-p", P], { author: undefined, env }).json;
const cd = runCli(["cache", "prune", "--dry-run", "-p", P], { author: undefined, env }).json;
const ca = runCli(["cache", "prune", "--area", "nowhere", "-p", P], { author: undefined, env }).json;
check("CLI cache info, cache prune --dry-run (removes nothing), a bad --area is bad_value", ci.ok && ci.user && cd.ok && cd.dry_run === true && ca.error?.code === "bad_value", { ci: !!ci.user, cd, ca });

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
