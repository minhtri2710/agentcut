// Project-tree writes do not follow symlinks or hard links: every place AgentCut writes (previews/, renders/, media/, .agentcut/, outputs,
// sidecars, the feedback store, the font cache) is checked with a link placed there first. A refused write is an EditError "unsafe_path"
// and the link's target is unchanged (content, entry list and directory mtimes, so create-then-remove behind a link is caught too);
// a link at the final name of an output is replaced by a regular file and its target is left alone.
// Run: bun tests/writes.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { fakeBin } from "./fake-bin.ts";
import { EditError } from "../src/model.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli, settled, undoLatest } from "./harness.ts";

const tmp = makeTmp("writes");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root (fonts/vision read it at load)
const api = await import("./author-api.ts");
// this suite's rows are about failed writes and the history files, not concurrency: a call reads the project's revision (info) and uses it
const redoLatest = async (project: string, steps = 1) => api.redo(project, steps, (await api.info(project)).revision);
const FB = await import("../src/feedback.ts");
const S = await import("../src/safe-write.ts");

const code = async (f: () => unknown) => { try { await f(); return "ok"; } catch (e: any) { return e.code ?? e.message; } };

const m = join(tmp, "media"); mkdirSync(m);
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3", "-f", "lavfi", "-i", "sine=f=440:duration=3", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(m, "av.mp4"));
copyFileSync(join(m, "av.mp4"), join(m, "other.mp4")); // a file no project has imported yet

let n = 0;
/** a project with one clip and a captions clip */
const project = async (name: string) => {
  const d = join(tmp, name);
  api.create(d, { preset: "reels" });
  await applyLatest(d, [{ op: "add_clip", track: "main", src: join(m, "av.mp4") },
    { op: "add_captions", words: [{ text: "one", start: 0, end: 0.5 }, { text: "two", start: 0.5, end: 1 }] }]);
  return d;
};
/** every entry under dir with its content (a link with its target) and every directory's mtime, the dir itself included */
const snap = (dir: string): string => [".", ...readdirSync(dir, { recursive: true }).map(String).sort()].map((e) => {
  const f = join(dir, e), st = lstatSync(f);
  return `${e}:${st.isSymbolicLink() ? "->" + readlinkSync(f) : st.isDirectory() ? "/" + st.mtimeMs : readFileSync(f, "utf8")}`;
}).join("\n");
/** a directory elsewhere in the suite's tmp dir, holding one file, with an old mtime so any later change shows */
const outside = (name: string) => {
  const d = join(tmp, `${name}-${++n}`);
  mkdirSync(d);
  writeFileSync(join(d, "keep.txt"), "keep");
  utimesSync(d, 1e9, 1e9);
  return d;
};
/** replace <project>/<rel> with a link to `to` */
const link = (p: string, rel: string, to: string) => { rmSync(join(p, rel), { recursive: true, force: true }); symlinkSync(to, join(p, rel)); };
const regular = (f: string) => lstatSync(f, { throwIfNoEntry: false })?.isFile() === true;

// ------------------------------------------------------------------ a directory of the project as a link
console.log("a project directory that is a link: refused, the target is unchanged");
{
  const dirAct: Record<string, [string, (p: string) => unknown][]> = {
    previews: [["preview_frame", (p) => api.frame(p, 1)], ["contact_sheet", (p) => api.sheet(p, { count: 2 })], ["scopes", (p) => api.scopes(p, 1)], ["audio_check", (p) => api.audioCheck(p, {})]],
    renders: [["export_captions", (p) => api.exportCaptions(p, {})], ["export_timeline", (p) => api.exportTimeline(p, {})], ["render", (p) => api.render(p, { draft: true, workers: 1 })]],
  };
  for (const [dir, acts] of Object.entries(dirAct)) for (const [name, act] of acts) {
    const p = await project(`dir-${dir}-${name}`), t = outside("target"), before = snap(t);
    link(p, dir, t);
    const c = await code(() => act(p));
    check(`${dir}/ as a link: ${name} -> unsafe_path, the target is unchanged`, c === "unsafe_path" && snap(t) === before, { c, now: snap(t) });
  }
  // render scratch space and the media copy target
  {
    const p = await project("dir-tmp"), t = outside("target"), before = snap(t);
    mkdirSync(join(p, ".agentcut"), { recursive: true });
    link(p, ".agentcut/tmp", t);
    const c = await code(() => api.render(p, { out: join(p, "renders", "a.mp4"), draft: true, workers: 1 }));
    check(".agentcut/tmp as a link: render -> unsafe_path, the target is unchanged", c === "unsafe_path" && snap(t) === before, { c, now: snap(t) });
  }
  {
    const p = await project("dir-media"), t = outside("target"), before = snap(t);
    link(p, "media", t);
    const c = await code(() => applyLatest(p, [{ op: "import_media", path: join(m, "other.mp4"), copy: true }]));
    check("media/ as a link: import_media copy=true -> unsafe_path, the target is unchanged", c === "unsafe_path" && snap(t) === before, { c, now: snap(t) });
  }
  {
    const p = await project("dir-agentcut"), t = outside("target"), before = snap(t);
    rmSync(join(p, ".agentcut"), { recursive: true });
    symlinkSync(t, join(p, ".agentcut"));
    const e = await code(() => applyLatest(p, [{ op: "add_marker", t: 1 }]));
    check(".agentcut as a link: apply -> unsafe_path, the target is unchanged", e === "unsafe_path" && snap(t) === before, { e, now: snap(t) });
  }
  {
    const d = join(tmp, "init-agentcut"), t = outside("target"), before = snap(t);
    mkdirSync(d);
    symlinkSync(t, join(d, ".agentcut"));
    const c = await code(() => api.create(d, { preset: "reels" }));
    check(".agentcut as a link: init -> unsafe_path, nothing else is created, the target is unchanged", c === "unsafe_path" && readdirSync(d).join() === ".agentcut" && snap(t) === before, { c, entries: readdirSync(d), now: snap(t) });
  }
  {
    const { runChat } = await import("../src/chat.ts");
    const bin = join(tmp, "fake-pi-bin");
    fakeBin(bin, "pi", "process.exit(0);");
    const p = await project("dir-chat-link"), t = outside("target"), before = snap(t);
    mkdirSync(join(p, ".agentcut"), { recursive: true });
    symlinkSync(t, join(p, ".agentcut", "chat"));
    const scratch = join(tmp, "chat-scratch"); mkdirSync(scratch);
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${prevPath}`;
    try {
      const c = await code(() => runChat("pi", p, scratch, "hi", undefined, () => {}, new AbortController().signal));
      check(".agentcut/chat as a link: runChat pi runs without it, the target is unchanged", c === "ok" && snap(t) === before && !readdirSync(join(scratch, "pi")).length, { c, now: snap(t) });
    } finally { process.env.PATH = prevPath; }
  }
}

// ------------------------------------------------------------------ the final name of an output as a link
console.log("an output path that is a link: replaced by a regular file, the target is unchanged");
{
  const outputs: [string, string, (p: string, out: string) => unknown][] = [
    ["preview_frame", ".jpg", (p, out) => api.frame(p, 1, { out })],
    ["contact_sheet", ".jpg", (p, out) => api.sheet(p, { count: 2, out })],
    ["scopes", ".jpg", (p, out) => api.scopes(p, 1, { out })],
    ["audio_check", ".png", (p, out) => api.audioCheck(p, { out })],
    ["export_captions", ".srt", (p, out) => api.exportCaptions(p, { out })],
    ["export_timeline", ".fcpxml", (p, out) => api.exportTimeline(p, { out })],
    ["render", ".mp4", (p, out) => api.render(p, { out, draft: true, workers: 1, sheet: false })],
  ];
  const p = await project("final-link");
  for (const where of ["inside the project", "outside the project"]) for (const dangling of [false, true]) for (const [name, ext, act] of outputs) {
    const dir = where === "inside the project" ? join(p, name === "render" ? "renders" : "previews") : outside("elsewhere");
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `${name}-${++n}${ext}`), target = join(tmp, `final-target-${n}.bin`);
    if (!dangling) writeFileSync(target, "keep");
    symlinkSync(target, out);
    const c = await code(() => act(p, out));
    check(`${name} to a ${dangling ? "dangling " : ""}link ${where}: ok, a regular file now, the target is unchanged`,
      c === "ok" && regular(out) && (dangling ? !existsSync(target) : readFileSync(target, "utf8") === "keep"), { c, kind: lstatSync(out).isSymbolicLink() ? "link" : "file" });
  }
}

// ------------------------------------------------------------------ the project under another spelling
console.log("an output path that names the project another way is checked like one inside it");
{
  const spellings: [string, (p: string) => string][] = [
    ["through a link to the project", (p) => { const a = join(tmp, `alias-${++n}`); symlinkSync(p, a); return a; }],
    ["through a link to the folder above it", (p) => { const a = join(tmp, `above-${++n}`); symlinkSync(dirname(p), a); return join(a, basename(p)); }],
  ];
  const priv = (p: string) => `/private${p}`;
  if (process.platform === "darwin" && existsSync(priv(tmp)) && realpathSync(priv(tmp)) === realpathSync(tmp)) spellings.push(["with /private in front", priv]);
  for (const [how, spell] of spellings) {
    const groups: [string, [string, string, (p: string, out: string) => unknown][]][] = [
      ["previews", [["preview_frame", ".jpg", (p, out) => api.frame(p, 1, { out })], ["contact_sheet", ".jpg", (p, out) => api.sheet(p, { count: 2, out })], ["scopes", ".jpg", (p, out) => api.scopes(p, 1, { out })]]],
      ["renders", [["export_captions", ".srt", (p, out) => api.exportCaptions(p, { out })], ["export_timeline", ".fcpxml", (p, out) => api.exportTimeline(p, { out })], ["render", ".mp4", (p, out) => api.render(p, { out, draft: true, workers: 1, sheet: false })]]],
    ];
    for (const [dir, acts] of groups) {
      const p = await project(`spelling-${dir}-${++n}`), t = outside("target"), before = snap(t);
      link(p, dir, t);
      const alias = spell(p);
      for (const [name, ext, act] of acts) {
        const c = await code(() => act(p, join(alias, dir, `named-${++n}${ext}`)));
        check(`${dir}/ as a link, ${name} to the project ${how}: unsafe_path, the target is unchanged`, c === "unsafe_path" && snap(t) === before, { c, now: snap(t) });
      }
    }
  }
}

// ------------------------------------------------------------------ a directory of the project that is a link to the project root
console.log("a project directory that is a link to the project root: refused, nothing new in the root");
{
  const cases: [string, string, (p: string) => unknown][] = [
    ["previews", "preview_frame, default output", (p) => api.frame(p, 1)],
    ["previews", "preview_frame, out typed as <root>/previews/x.jpg", (p) => api.frame(p, 1, { out: join(p, "previews", "x.jpg") })],
    ["renders", "export_timeline, default output", (p) => api.exportTimeline(p, {})],
    ["media", "import_media copy=true", (p) => applyLatest(p, [{ op: "import_media", path: join(m, "other.mp4"), copy: true }])],
  ];
  for (const [dir, what, act] of cases) {
    const p = await project(`rootlink-${dir}-${++n}`);
    link(p, dir, p);
    utimesSync(p, 1e9, 1e9);
    const before = `${readdirSync(p).sort().join()}|${lstatSync(p).mtimeMs}`;
    const c = await code(() => act(p));
    const now = `${readdirSync(p).sort().join()}|${lstatSync(p).mtimeMs}`;
    check(`${dir}/ as a link to the project root: ${what} -> unsafe_path, nothing new in the root`, c === "unsafe_path" && now === before, { c, before, now });
  }
}

// ------------------------------------------------------------------ a timeline name in a default output path
console.log("a timeline name with separators or dots: default outputs stay one file in renders/");
{
  for (const name of ["../../up", "a/b\\c", "..", ".hidden", "/abs/x", ""]) {
    const p = await project(`name-${++n}`);
    const f = JSON.parse(readFileSync(join(p, "project.json"), "utf8")); f.name = name; writeFileSync(join(p, "project.json"), JSON.stringify(f)); // a received project.json is not limited to what set_settings accepts
    const out: any = await api.exportTimeline(p, {});
    const cap: any = await api.exportCaptions(p, {});
    for (const [what, o] of [["export_timeline", out.output], ["export_captions", cap.output]]) {
      check(`name ${JSON.stringify(name)}: ${what} writes directly in renders/, not hidden`, typeof o === "string" && dirname(o) === join(p, "renders") && !basename(o).startsWith("."), { o });
    }
  }
}

// ------------------------------------------------------------------ default output names
console.log("default output names: each call gets its own file, and a failed call gives its name back");
{
  const p = await project("names");
  const proj = api.openProject(p);
  const dir = join(p, "renders");
  const names = Array.from({ length: 6 }, () => proj.defaultOutput(".mp4", "draft"));
  check("calls in a row give different paths, each reserved as an empty file", new Set(names).size === names.length && names.every((f) => lstatSync(f).size === 0), names);
  for (const f of names) rmSync(f, { force: true });
  const a: any = await api.exportCaptions(p, {}), b: any = await api.exportCaptions(p, {});
  check("two default-named caption exports in a row are two files with content", a.output !== b.output && lstatSync(a.output).size > 0 && lstatSync(b.output).size > 0, [a.output, b.output]);
  for (const f of [a.output, b.output]) rmSync(f, { force: true });
  let seen = -1;
  const stop = { throwIfAborted() { seen = readdirSync(dir).length; throw new Error("stop"); } } as unknown as AbortSignal;
  const err = await api.render(p, { draft: true, sheet: false, signal: stop }).catch((e: any) => e);
  check("a render that fails after its name was reserved leaves no file behind", err?.message === "stop" && seen === 1 && readdirSync(dir).length === 0, { seen, left: readdirSync(dir), err: err?.message });
  const explicit = join(dir, "mine.srt");
  writeFileSync(explicit, "old");
  await api.exportCaptions(p, { out: explicit });
  check("an explicit output still replaces the file at that name", readFileSync(explicit, "utf8") !== "old");
}

// ------------------------------------------------------------------ a directory at the output's name
console.log("an output path that is a directory: refused with unsafe_path, no temp file is left");
{
  const outputs: [string, string, string, (p: string, out: string) => unknown][] = [
    ["preview_frame", "previews", ".jpg", (p, out) => api.frame(p, 1, { out })],
    ["contact_sheet", "previews", ".jpg", (p, out) => api.sheet(p, { count: 2, out })],
    ["scopes", "previews", ".jpg", (p, out) => api.scopes(p, 1, { out })],
    ["audio_check", "previews", ".png", (p, out) => api.audioCheck(p, { out })],
    ["export_captions", "renders", ".srt", (p, out) => api.exportCaptions(p, { out })],
    ["export_timeline", "renders", ".fcpxml", (p, out) => api.exportTimeline(p, { out })],
    ["render", "renders", ".mp4", (p, out) => api.render(p, { out, draft: true, workers: 1, sheet: false })],
  ];
  const p = await project("final-dir");
  for (const [name, dir, ext, act] of outputs) {
    const out = join(p, dir, `dir-${++n}${ext}`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "keep.txt"), "keep");
    const c = await code(() => act(p, out));
    check(`${name} to a directory: unsafe_path, the directory is unchanged, no temp file`,
      c === "unsafe_path" && readFileSync(join(out, "keep.txt"), "utf8") === "keep" && readdirSync(join(p, dir)).every((f) => !f.includes(".part-")), { c, entries: readdirSync(join(p, dir)) });
  }
}

// ------------------------------------------------------------------ temp files in flight
console.log("cache prune: only `.part-<pid>-` names count as in flight");
{
  const p = await project("in-flight"), old = join(p, "previews", `old.${process.pid}.tmp`), live = join(p, "previews", `new.part-${process.pid}-abcdef.jpg`);
  writeFileSync(old, "x");
  writeFileSync(live, "y");
  await api.cache.prune(p, { maxMb: 0 });
  check("a `.<pid>.tmp` file of a live pid is pruned, a `.part-<pid>-` file is kept", !existsSync(old) && existsSync(live), { old: existsSync(old), live: existsSync(live) });
}

// ------------------------------------------------------------------ volumes without hard links
console.log("volumes without hard links: a named error, and init leaves nothing behind");
{
  for (const c of ["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "ENOSYS"]) {
    const e = S.linkRefusal?.({ code: c });
    check(`link error ${c} -> unsupported_fs with a hint naming the volume types`, e?.code === "unsupported_fs" && /APFS, NTFS or ext4/.test(e.hint ?? "") && /media/.test(e.hint ?? ""), e);
  }
  check("EEXIST and EACCES are not volume errors", ["EEXIST", "EACCES", "ENOENT"].every((c) => S.linkRefusal?.({ code: c }) === null));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    // a root that cannot be written to makes the first write fail the way the link probe does on such a volume: the root init made is removed again
    const root = join(tmp, "init-no-skeleton"), keep = process.umask(0o777);
    let c: string;
    try { c = await code(() => api.create(root, { preset: "reels" })); } finally { process.umask(keep); if (existsSync(root)) chmodSync(root, 0o700); } // a regression must not leave a dir the suite cannot remove
    check("init that cannot use its new root fails and removes the root it made", c !== "ok" && !existsSync(root), { c, exists: existsSync(root) });
  }
}

// ------------------------------------------------------------------ redo after a save
console.log("after a save the redo stack is empty, or the save did not happen");
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const text = (t: string) => [{ op: "add_clip", track: "text", type: "text", text: t, duration: 1 }];
  const texts = (p: string) => JSON.parse(readFileSync(join(p, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "text").map((c: any) => c.text).join();
  const undone = async (name: string) => { const p = await project(name); await applyLatest(p, text("a")); await undoLatest(p, 1); return p; }; // redo holds "a"
  {
    // a redo dir that cannot be emptied: the save either does not happen, or leaves nothing a redo could replay
    const p = await undone("redo-stuck"), hist = join(p, ".agentcut", "history"), redo = join(hist, "redo");
    chmodSync(redo, 0o500);
    let c: string;
    try { c = await code(() => applyLatest(p, text("b"))); } finally { if (existsSync(redo)) chmodSync(redo, 0o700); for (const e of readdirSync(hist)) if (e.startsWith(".redo-")) chmodSync(join(hist, e), 0o700); } // a leftover must stay removable for the suite
    const saved = texts(p) === "b", left = api.history(p).redo.length;
    check("redo/ cannot be emptied: the save is refused with nothing written, or redo is empty", saved ? c === "ok" && left === 0 : c !== "ok" && texts(p) === "" && left === 1, { c, texts: texts(p), left });
    const r = await code(() => redoLatest(p));
    check("  and redo does not replay the superseded edit over the saved one", saved ? r === "empty_history" && texts(p) === "b" : r === "ok" && texts(p) === "a", { r, texts: texts(p) });
  }
  {
    // the write fails after redo was moved aside: history is as it was, redo still replays
    const p = await undone("redo-write-fails"), before = api.history(p);
    chmodSync(p, 0o500); // no file can be created in the project dir
    let c: string;
    try { c = await code(() => applyLatest(p, text("b"))); } finally { chmodSync(p, 0o700); }
    check("a save whose write fails keeps the history (undo and redo) as it was", c !== "ok" && JSON.stringify(api.history(p)) === JSON.stringify(before) && texts(p) === "", { c, before, after: api.history(p) });
    check("  and redo still replays the undone edit", (await code(() => redoLatest(p))) === "ok" && texts(p) === "a", texts(p));
  }
  // a stack at its cap of 100 entries: a call that fails keeps every entry (the prune comes after the commit point)
  {
    const stackText = (p: string, name: string) => { const d = join(p, ".agentcut", "history", name); return readdirSync(d).sort().map((e) => `${e}:${readFileSync(join(d, e), "utf8")}`).join("\n"); };
    const fill = (p: string, name: string, k: number) => { // copy the newest entry to higher names until the stack holds k
      const d = join(p, ".agentcut", "history", name), e = readdirSync(d).sort(), last = e[e.length - 1];
      for (let i = e.length; i < k; i++) copyFileSync(join(d, last), join(d, `${String(9000 + i).padStart(19, "0")}.json`));
    };
    const failing = async (p: string, mode: "write" | "rename", f: () => unknown) => {
      const dir = mode === "write" ? p : join(p, ".agentcut", "history"); // no file can be created in the project dir / redo cannot be renamed
      chmodSync(dir, 0o500);
      try { return await code(f); } finally { chmodSync(dir, 0o700); for (const e of readdirSync(join(p, ".agentcut", "history"))) if (e.startsWith(".redo-")) chmodSync(join(p, ".agentcut", "history", e), 0o700); }
    };
    for (const mode of ["write", "rename"] as const) {
      const p = await undone(`cap-save-${mode}`);
      fill(p, "undo", 100);
      const before = stackText(p, "undo"), red = stackText(p, "redo");
      const c = await failing(p, mode, () => applyLatest(p, text("b")));
      check(`a save that fails at the ${mode} at 100 undo entries keeps all 100, unchanged`, c !== "ok" && stackText(p, "undo") === before && stackText(p, "redo") === red && readdirSync(join(p, ".agentcut", "history", "undo")).length === 100, { c, n: readdirSync(join(p, ".agentcut", "history", "undo")).length });
    }
    {
      const p = await undone("cap-save-ok");
      fill(p, "undo", 100);
      const r: any = await applyLatest(p, text("b")), kept = readdirSync(join(p, ".agentcut", "history", "undo")).length, under: any = await undoLatest(p, 1);
      check("a save that succeeds at 100 undo entries prunes back to 100 and says so (history_dropped 1, with its hint); a write under the cap says nothing",
        r.history_dropped === 1 && typeof r.history_hint === "string" && kept === 100 && !("history_dropped" in under), [r, kept, under]);
    }
    {
      const p = await project("cap-undo-ok");
      await applyLatest(p, text("a")); await applyLatest(p, text("b")); await undoLatest(p, 1);
      fill(p, "redo", 100);
      const r: any = await undoLatest(p, 1);
      check("an undo that succeeds at 100 redo entries prunes the redo stack back to 100 and says so (history_dropped 1)", r.history_dropped === 1 && readdirSync(join(p, ".agentcut", "history", "redo")).length === 100, r);
    }
    {
      const p = await undone("cap-undo");
      fill(p, "redo", 100);
      const before = stackText(p, "redo"), undo = stackText(p, "undo");
      const c = await failing(p, "write", () => undoLatest(p, 1));
      check("an undo that fails at the write with 100 redo entries keeps all 100, unchanged", c !== "ok" && stackText(p, "redo") === before && stackText(p, "undo") === undo, { c, n: readdirSync(join(p, ".agentcut", "history", "redo")).length });
    }
  }
}

// ------------------------------------------------------------------ history order
console.log("history entries order by number: a planted name with more digits than the writer's does not reorder undo");
{
  const text = (t: string) => [{ op: "add_clip", track: "text", type: "text", text: t, duration: 1 }];
  const texts = (p: string) => JSON.parse(readFileSync(join(p, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "text").map((c: any) => c.text).join();
  const p = await project("history-order"), undo = join(p, ".agentcut", "history", "undo");
  await applyLatest(p, text("a"));
  copyFileSync(join(undo, readdirSync(undo).sort()[0]), join(undo, "9999999999999999999.json")); // the writer's next name has 20 digits
  await applyLatest(p, text("b"));
  await undoLatest(p, 1);
  check("after a save, undo restores the state just before it", texts(p) === "a", texts(p));
}

console.log("history entries with equal numeric values order by name, whichever file was created first");
{
  const text = (t: string) => [{ op: "add_clip", track: "text", type: "text", text: t, duration: 1 }];
  const texts = (p: string) => JSON.parse(readFileSync(join(p, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "text").map((c: any) => c.text).join();
  const got: string[] = [];
  for (const order of [["02", "2"], ["2", "02"]]) {
    const p = await project(`history-tie-${order.join("-")}`), undo = join(p, ".agentcut", "history", "undo");
    await applyLatest(p, text("a"));
    await applyLatest(p, text("b"));
    const [first, second] = readdirSync(undo).sort().slice(-2); // the states before "a" and before "b"
    for (const name of order) copyFileSync(join(undo, name === "2" ? second : first), join(undo, `${name}.json`)); // 2.json holds the later state, 02.json the earlier
    rmSync(join(undo, first)); rmSync(join(undo, second));
    await undoLatest(p, 1);
    got.push(texts(p));
  }
  check("after planting 02.json and 2.json in either order, undo restores the entry whose name sorts last", got[0] === got[1] && got[0].includes("a"), got);
}

// ------------------------------------------------------------------ sidecars of a render
console.log("sidecar names next to a render that are links: the targets are unchanged");
{
  const p = await project("sidecars"), out = join(p, "renders", "s.mp4");
  mkdirSync(join(p, "renders"), { recursive: true });
  const targets: string[] = [];
  for (const f of [`${out}.subs.srt`, `${out}.subs.mp4`]) {
    const t = join(tmp, `sidecar-target-${++n}.bin`);
    writeFileSync(t, "keep");
    symlinkSync(t, f);
    targets.push(t);
  }
  const r: any = await api.render(p, { out, draft: true, workers: 1, subtitles: true }).catch((e) => e);
  check("render with subtitles completes; its contact sheet is in previews/", !!r.output && r.subtitles?.cues > 0 && dirname(r.contact_sheet ?? "") === join(p, "previews"), { code: r.code, message: r.message, sheet: r.contact_sheet });
  check("the sidecar links' targets are unchanged", targets.every((t) => readFileSync(t, "utf8") === "keep"));
  check("the contact sheet is a regular file and none sits next to the output", regular(r.contact_sheet) && readdirSync(join(p, "renders")).every((f) => !f.endsWith(".sheet.jpg")), readdirSync(join(p, "renders")));
  check("no sidecar is left behind", readdirSync(join(p, "renders")).every((f) => !f.includes(".part-")), readdirSync(join(p, "renders")));
}

// ------------------------------------------------------------------ media/ copy
console.log("import_media copy=true: a link at the copy's name is never written through");
{
  const p = await project("media-link"), target = join(tmp, "media-target.bin");
  symlinkSync(target, join(p, "media", "other.mp4"));
  const r: any = await applyLatest(p, [{ op: "import_media", path: join(m, "other.mp4"), copy: true }]);
  const copies = readdirSync(join(p, "media")).sort();
  check("a dangling link at media/other.mp4: the copy takes the next free name, the link target is not created", !existsSync(target) && copies.includes("other-1.mp4") && regular(join(p, "media", "other-1.mp4")), { copies, r: r.results?.[0] });
  const q = await project("media-link-file"), keep = join(tmp, "media-target-file.bin");
  writeFileSync(keep, "keep");
  symlinkSync(keep, join(q, "media", "other.mp4"));
  await applyLatest(q, [{ op: "import_media", path: join(m, "other.mp4"), copy: true }]);
  check("a link to a file at media/other.mp4: the file is unchanged", readFileSync(keep, "utf8") === "keep" && regular(join(q, "media", "other-1.mp4")));
}

// ------------------------------------------------------------------ ops that write into media/
console.log("copy and speech ops: a dry run or a refused batch leaves nothing in media/");
{
  const p = await project("media-stage"), list = () => readdirSync(join(p, "media")).sort().join(","), before = list();
  const copy = { op: "import_media", path: join(m, "other.mp4"), copy: true };
  await applyLatest(p, [copy], { dryRun: true });
  check("dry run: media/ is unchanged", list() === before, list());
  const bad = await code(() => applyLatest(p, [copy, { op: "add_clip", track: "main", src: join(tmp, "no-such-file.mp4") }]));
  check("a batch refused by a later op: media/ is unchanged", bad !== "ok" && list() === before, { bad, now: list() });
  const note = join(tmp, "note.txt");
  writeFileSync(note, "not media");
  const nm = await code(() => applyLatest(p, [{ op: "import_media", path: note, copy: true }]));
  check("a file that is not media is refused and not copied", nm !== "ok" && list() === before, { nm, now: list() });
  if (process.platform === "darwin") {
    const vo = { op: "add_voiceover", text: "Hi.", voice: "Linh" };
    await applyLatest(p, [vo], { dryRun: true });
    const dry = list();
    const bad2 = await code(() => applyLatest(p, [vo, { op: "add_clip", track: "main", src: join(tmp, "no-such-file.mp4") }]));
    check("speech: a dry run and a refused batch leave no .wav in media/", dry === before && bad2 !== "ok" && list() === before, { dry, bad2, now: list() });
    await applyLatest(p, [vo]);
    check("speech: a saved batch keeps its .wav", list().split(",").some((f) => f.endsWith(".wav")), list());
  }
  await applyLatest(p, [copy]);
  check("a saved batch keeps the copy", regular(join(p, "media", "other.mp4")), list());
}

// ------------------------------------------------------------------ outputs may not replace the project's own files
console.log("render/export/caption/preview output at project.json, .agentcut/ or an asset file: output_is_source, the file is unchanged");
{
  const own = join(tmp, "own-source.mp4"), tgt = join(tmp, "link-target.mp4"), lnk = join(tmp, "link-source.mp4");
  copyFileSync(join(m, "av.mp4"), own);
  copyFileSync(join(m, "av.mp4"), tgt);
  symlinkSync(tgt, lnk);
  const p = await project("out-source");
  await applyLatest(p, [{ op: "import_media", path: own }, { op: "import_media", path: join(m, "other.mp4"), copy: true }, { op: "import_media", path: lnk }]);
  const pj = join(p, "project.json"), inMedia = join(p, "media", "other.mp4"), hist = join(p, ".agentcut", "history", "undo", "x.mp4");
  const sums = () => [pj, own, inMedia, tgt].map((f) => readFileSync(f).toString("base64")).join("|"), before = sums();
  const rows: [string, () => unknown][] = [
    ["render over an asset outside the project", () => api.render(p, { out: own, draft: true, sheet: false })],
    ["render over a copied asset in media/", () => api.render(p, { out: inMedia, draft: true, sheet: false })],
    ["render into .agentcut/", () => api.render(p, { out: hist, draft: true, sheet: false })],
    ["export_timeline over project.json", () => api.exportTimeline(p, { format: "fcpxml", out: pj })],
    ["otio over an asset", () => api.exportTimeline(p, { format: "otio", out: inMedia })],
    ["export_captions over project.json", () => api.exportCaptions(p, { out: pj, format: "srt" })],
    ["preview_frame over project.json", () => api.frame(p, 1, { out: pj })],
    ["scopes over an asset", () => api.scopes(p, 1, { out: own })],
    ["render over the target of a symlinked asset", () => api.render(p, { out: tgt, draft: true, sheet: false })],
  ];
  for (const [name, f] of rows) check(`${name}: output_is_source`, (await code(f)) === "output_is_source" && sums() === before, name);
  const up = join(p, "PROJECT.JSON");
  if (S.lexists(up)) check("project.json under another letter case: output_is_source", (await code(() => api.exportTimeline(p, { format: "fcpxml", out: up }))) === "output_is_source" && sums() === before);
}

console.log("two files whose 64-bit ids round to the same number are two files (NTFS ids pass 2^53)");
{
  const p = await project("wide-ids"), out = join(p, "renders", "o.mp4"), child = join(tmp, "wide-ids.ts");
  copyFileSync(join(m, "av.mp4"), out);
  writeFileSync(child, `import { mock } from "bun:test";
import * as fs from "node:fs";
const { statSync, lstatSync } = fs;
// every file gets an id past 2^53, one apart from the next: equal as numbers, different as the integers they are
const seen: string[] = [];
const wide = (stat: any) => (f: string, o?: any) => {
  const s = stat(f, o), id = (1n << 60n) + BigInt(seen.includes(f) ? seen.indexOf(f) : seen.push(f) - 1);
  return Object.assign(s, { ino: o?.bigint ? id : Number(id) });
};
mock.module("node:fs", () => ({ ...fs, statSync: wide(statSync), lstatSync: wide(lstatSync) }));
const { refuseSource } = await import(${JSON.stringify(join(import.meta.dirname, "..", "src", "project.ts"))});
try { refuseSource(process.argv[2], { assets: {}, tracks: [] }, process.argv[3]); console.log("ok"); } catch (e: any) { console.log(e.code, e.message); }
`);
  const r = spawnSync(process.execPath, ["--no-install", child, p, out], { encoding: "utf8" });
  check("an existing output is not taken for project.json", r.stdout.trim() === "ok", [r.stdout, r.stderr.slice(-400)]);
}

console.log("output paths through another spelling of the root, font files, and assets that cannot be inspected");
{
  const entry = (root: string) => join(root, ".agentcut", "history", "undo", "0000000000000000099.json");
  const via = async (root: string, label: string) => {
    const c = await code(() => api.render(root, { out: join(entry(root), "x.mp4"), draft: true, sheet: false }));
    check(`${label}: output below a missing history entry is output_is_source, nothing is created`, c === "output_is_source" && !S.lexists(entry(root)), { c });
  };
  // a symlinked root
  {
    const p = await project("spelling"), lnk = join(tmp, "spelling-link");
    symlinkSync(p, lnk);
    await via(lnk, "root through a symlink");
  }
  // plain /tmp is /private/tmp on macOS (Windows has no /tmp)
  if (process.platform !== "win32" && realpathSync("/tmp") !== "/tmp") {
    const root = mkdtempSync("/tmp/agentcut-writes-");
    try { api.create(root, { preset: "reels" }); await applyLatest(root, [{ op: "add_clip", track: "main", src: join(m, "av.mp4") }]); await via(root, "root under /tmp"); } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // font files: a path a clip names, and anything in <root>/fonts/
  {
    const p = await project("fonts"), font = join(tmp, "Brand.ttf"), inFonts = join(p, "fonts", "Own.ttf");
    writeFileSync(font, "font bytes");
    mkdirSync(join(p, "fonts"), { recursive: true });
    writeFileSync(inFonts, "font bytes");
    await applyLatest(p, [{ op: "add_clip", track: "text", type: "text", text: "hi", duration: 1, font }]);
    const rows: [string, () => unknown, string][] = [
      ["render over a font file a clip uses", () => api.render(p, { out: font, draft: true, sheet: false }), font],
      ["export_timeline over a font file a clip uses", () => api.exportTimeline(p, { format: "fcpxml", out: font }), font],
      ["render over a file in fonts/", () => api.render(p, { out: inFonts, draft: true, sheet: false }), inFonts],
      ["export_captions into fonts/", () => api.exportCaptions(p, { out: join(p, "fonts", "new.srt"), format: "srt" }), join(p, "fonts", "new.srt")],
    ];
    for (const [name, f, file] of rows) check(`${name}: output_is_source, the font is unchanged`, (await code(f)) === "output_is_source" && (!regular(file) || readFileSync(file, "utf8") === "font bytes"), name);
  }
  // an asset path that cannot be inspected is a named refusal
  {
    const p = await project("loop"), a = join(tmp, "loop-a"), b = join(tmp, "loop-b");
    symlinkSync(b, a); symlinkSync(a, b);
    const tl = JSON.parse(readFileSync(join(p, "project.json"), "utf8"));
    tl.assets.looped = { kind: "video", path: a };
    writeFileSync(join(p, "project.json"), JSON.stringify(tl, null, 2));
    const out = join(p, "renders", "l.wav"); // an existing output is compared with each asset by file identity
    mkdirSync(join(p, "renders"), { recursive: true });
    writeFileSync(out, "keep");
    const c = await code(() => api.analyze.tts("hi", out, undefined, undefined, p)); // tts checks the output before any validation
    check("an asset that is a symlink loop: the output is refused with unsafe_path, not a raw error", c === "unsafe_path" && readFileSync(out, "utf8") === "keep", c);
  }
  // an asset below a looping directory, the output not made yet: only the realpath of the asset's parent can see it
  {
    const p = await project("loop-dir"), a = join(tmp, "loopdir-a"), b = join(tmp, "loopdir-b"), out = join(p, "renders", "n.wav");
    symlinkSync(b, a); symlinkSync(a, b);
    const tl = JSON.parse(readFileSync(join(p, "project.json"), "utf8"));
    tl.assets.looped = { kind: "video", path: join(a, "x.mp4") };
    writeFileSync(join(p, "project.json"), JSON.stringify(tl, null, 2));
    const c = await code(() => api.analyze.tts("hi", out, undefined, undefined, p)); // tts checks the output before any validation
    check("an asset below a looping directory: the output is refused with unsafe_path, nothing is written", c === "unsafe_path" && !S.lexists(out), c);
  }
  // a damaged project.json: the scans skip what cannot name a file, and tts (which does not validate) gets the usual refusal
  const damage: [string, (tl: any) => void, (tl: any, p: string) => string][] = [
    ["a null track", (tl) => { tl.tracks = [null]; }, (_, p) => join(p, "project.json")],
    ["a null clip", (tl) => { tl.tracks = [{ id: "t", clips: [null] }]; }, (_, p) => join(p, "project.json")],
    ["tracks that is not a list", (tl) => { tl.tracks = {}; }, (_, p) => join(p, "project.json")],
    // listed first, so the scan meets it before the asset the output names (project.json would be matched before any asset is read)
    ["an asset whose path is not a string", (tl) => { tl.assets = { x: { kind: "video", path: 5 }, ...tl.assets }; }, (tl) => Object.values<any>(tl.assets).find((a) => typeof a.path === "string").path],
  ];
  for (const [name, f, target] of damage) {
    const p = await project(`damaged-${name.replace(/\W+/g, "-")}`);
    const tl = JSON.parse(readFileSync(join(p, "project.json"), "utf8"));
    f(tl);
    writeFileSync(join(p, "project.json"), JSON.stringify(tl, null, 2));
    const out = target(tl, p), before = readFileSync(out);
    const c = await code(() => api.analyze.tts("hi", out, undefined, undefined, p));
    check(`tts with project.json holding ${name}: output_is_source, not a raw error`, c === "output_is_source" && readFileSync(out).equals(before), c);
  }
}

// ------------------------------------------------------------------ feedback store and font cache (outside the project tree)
console.log("the feedback store and the font cache");
{
  const home = process.env.AGENTCUT_HOME!, fb = join(home, "feedback");
  const note = () => code(() => FB.addNote({ kind: "idea", title: `note ${++n}` }));
  // feedback/ as a link
  {
    const t = outside("fb-target"), before = snap(t);
    rmSync(fb, { recursive: true, force: true }); // events recorded by the calls above
    mkdirSync(home, { recursive: true });
    symlinkSync(t, fb);
    const c = await note();
    FB.recordEvent({ type: "call", cmd: "probe", ms: 1 });
    check("feedback/ as a link: add -> unsafe_path, an event is dropped, the target is unchanged", c === "unsafe_path" && snap(t) === before, { c, now: snap(t) });
    rmSync(fb);
  }
  // events.jsonl and notes.json as links, and as a second hard link
  mkdirSync(fb, { recursive: true });
  for (const name of ["events.jsonl", "notes.json"]) {
    const t = join(tmp, `fb-${name}`);
    writeFileSync(t, name === "notes.json" ? "[]" : "keep\n");
    rmSync(join(fb, name), { force: true });
    symlinkSync(t, join(fb, name));
    const c = await note();
    FB.recordEvent({ type: "call", cmd: "probe", ms: 1 });
    check(`${name} as a link: the target is unchanged`, readFileSync(t, "utf8") === (name === "notes.json" ? "[]" : "keep\n"), { c });
    rmSync(join(fb, name));
  }
  check("notes.json written over a link is a regular file", regular(join(fb, "notes.json")) || !existsSync(join(fb, "notes.json")));
  {
    const t = join(tmp, "fb-hard.jsonl");
    writeFileSync(t, "keep\n");
    rmSync(join(fb, "events.jsonl"), { force: true });
    linkSync(t, join(fb, "events.jsonl"));
    FB.recordEvent({ type: "call", cmd: "probe", ms: 1 });
    check("events.jsonl with another hard link: nothing is appended", readFileSync(t, "utf8") === "keep\n");
    rmSync(join(fb, "events.jsonl"));
    FB.recordEvent({ type: "call", cmd: "probe", ms: 1 });
    check("a normal events.jsonl is still appended to", /"cmd":"probe"/.test(readFileSync(join(fb, "events.jsonl"), "utf8")));
  }
  {
    const file = join(fb, "notes.json");
    rmSync(file, { force: true });
    check("missing notes.json lists no notes", FB.listNotes().length === 0);
    check("resolving a missing store reports not_found", await code(() => FB.resolveNote("fb001")) === "not_found" && !existsSync(file));
    const added = await FB.addNote({ kind: "idea", title: "keep this note" });
    check("a missing store can be created and read", FB.listNotes()[0]?.id === added.id);
    await FB.resolveNote(added.id);
    check("a valid store can be resolved", FB.listNotes()[0]?.status === "resolved");
    for (const contents of ["", '[{"id":"fb001"}']) {
      writeFileSync(file, contents);
      for (const [name, act] of [
        ["add", () => FB.addNote({ title: "another note" })],
        ["resolve", () => FB.resolveNote(added.id)],
        ["list", () => FB.listNotes()],
      ] as const) {
        let err: any;
        try { await act(); } catch (e) { err = e; }
        check(`${name} rejects invalid notes JSON without changing it (${JSON.stringify(contents)})`,
          err instanceof EditError && err.code === "bad_json" && err.message.includes(file)
          && err.hint?.includes("fix or move") && readFileSync(file, "utf8") === contents, err);
      }
    }
    rmSync(file);
    mkdirSync(file);
    for (const [name, act] of [
      ["add", () => FB.addNote({ title: "another note" })],
      ["resolve", () => FB.resolveNote(added.id)],
      ["list", () => FB.listNotes()],
    ] as const) {
      const c = await code(act);
      check(`${name} rethrows a notes read error without replacing the directory`, c === "EISDIR" && lstatSync(file).isDirectory(), c);
    }
    rmSync(file, { recursive: true });
  }
  // font cache
  {
    const cache = join(process.env.AGENTCUT_CACHE!, "font-families.json"), t = join(tmp, "font-target.bin");
    mkdirSync(process.env.AGENTCUT_CACHE!, { recursive: true });
    writeFileSync(t, "keep");
    rmSync(cache, { force: true });
    symlinkSync(t, cache);
    const F = await import("../src/fonts.ts");
    await (await import("../src/canvas.ts")).loadCanvas();
    F.refreshFonts(); // the family list is cached in this process: force the cache write
    F.fontsKnown();
    check("font cache path as a link: the target is unchanged, the cache is a regular file", readFileSync(t, "utf8") === "keep" && regular(cache), { kind: lstatSync(cache).isSymbolicLink() ? "link" : "file" });
  }
}

console.log("subtitle mux part file carries the host tag (the render sweep can remove it after a crash)");
{
  const bin = join(tmp, "fakebin"), rec = join(tmp, "mux-output.txt");
  fakeBin(bin, "ffmpeg", '(await import("node:fs")).writeFileSync(process.env.AGENTCUT_TEST_MUX_REC, process.argv.at(-1)); process.exit(1);');
  const { embedSubtitles } = await import("../src/subtitles.ts");
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`; process.env.AGENTCUT_TEST_MUX_REC = rec;
  let c: string;
  try { c = await code(() => embedSubtitles(join(tmp, "out.mp4"), [{ start: 0, end: 1, text: "x", clip: "c" }])); } finally { process.env.PATH = path; delete process.env.AGENTCUT_TEST_MUX_REC; }
  const name = existsSync(rec) ? basename(readFileSync(rec, "utf8")) : "";
  check("embedSubtitles writes its part file under a host-tagged name", c === "encode_failed" && new RegExp(`^out\\.part-${process.pid}-${S.HOST_TAG}-[0-9a-f]{12}\\.mp4$`).test(name), { c, name, tag: S.HOST_TAG });
}

// ------------------------------------------------------------------ a folder that cannot be written
console.log("a folder that cannot be written is the named error not_writable, with a hint naming the folder");
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const run = (args: string[], cwd: string) => {
    const r = runCli(args, { cwd, author: "writes-test" });
    return { status: r.status, ...r.json };
  };
  const readOnly = <T,>(dir: string, f: () => T): T => { chmodSync(dir, 0o555); try { return f(); } finally { chmodSync(dir, 0o700); } }; // always writable again: the suite removes it
  const refused = (what: string, r: any, dir: string) => check(`${what}: not_writable, exit 1, the hint names the folder`, r.status === 1 && r.error?.code === "not_writable" && r.error.hint.includes(basename(dir)), r);
  const a = await project("nw-add"), u = await project("nw-undo"), o = await project("nw-render");
  const aRev = String((await api.info(a)).revision);
  refused("add in a project folder without write access", readOnly(a, () => run(["op", "add_marker", "t=1", "--revision", aRev], a)), a);
  const uSaved = await applyLatest(u, [{ op: "add_marker", t: 1 }]);
  refused("undo in a project folder without write access", readOnly(u, () => run(["undo", "--revision", String(uSaved.revision)], u)), u);
  const parent = join(tmp, "nw-parent"); mkdirSync(parent);
  refused("init under a folder without write access", readOnly(parent, () => run(["init", join(parent, "proj"), "--preset", "reels"], tmp)), parent);
  check("  and init leaves no folder behind", !existsSync(join(parent, "proj")));
  const outDir = join(tmp, "nw-out"); mkdirSync(outDir);
  const r = readOnly(outDir, () => run(["render", "-o", join(outDir, "o.mp4"), "--draft", "--no-sheet"], o));
  refused("render -o into a folder without write access", r, outDir);
  check("  and the render stops before encoding (no encoder error)", r.error?.code !== "encode_failed" && readdirSync(outDir).length === 0, r);
  const deep = readOnly(outDir, () => run(["render", "-o", join(outDir, "new", "sub", "o.mp4"), "--draft", "--no-sheet"], o));
  check("render -o into folders that do not exist below one without write access: the hint names the one that exists", deep.error?.code === "not_writable" && deep.error.hint.includes(basename(outDir)) && !deep.error.hint.includes("/new"), deep);
  const eperm = S.notWritable({ code: "EPERM", path: join(tmp, "x", "f") }), eacces = S.notWritable({ code: "EACCES", path: join(tmp, "x", "f") });
  check("EPERM also says the file may be in use or the folder protected; EACCES does not", /in use/.test(eperm?.hint ?? "") && !/in use/.test(eacces?.hint ?? ""), { eperm, eacces });
  // removeTemp in a process of its own (stderr is the process's fd 2): a temp folder whose parent is read-only is left, named on stderr, and
  // nothing is thrown; with the stderr reader closed (a client that only reads stdout), or with stderr a pipe that is already full and that
  // nobody reads (a client that ignores stderr: a FIFO filled first and held open), the result still reaches stdout
  const held = join(tmp, "nw-temp"), scratch = join(held, "render-1-x"), rtScript = join(tmp, "remove-temp.ts");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(rtScript, `import { removeTemp } from ${JSON.stringify(join(import.meta.dir, "../src/safe-write.ts"))};
for await (const _ of process.stdin) { /* the parent ends stdin once its stderr reader is closed or kept */ }
let thrown = null;
try { await removeTemp(process.argv[2]); } catch (e) { thrown = String(e); }
process.stdout.write(JSON.stringify({ thrown }) + "\\n");
`);
  // "full": the row ends when the result line arrives (the buffered note may keep the child's stderr busy) or after 10 s
  const fifo = join(tmp, "remove-temp-stderr");
  spawnSync("mkfifo", [fifo]);
  const runRemove = (errMode: "read" | "closed" | "full") => new Promise<{ status: number | null; signal: string | null; out: string; err: string }>((done) => {
    let rfd = -1, wfd: number | "pipe" = "pipe";
    if (errMode === "full") {
      rfd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK); wfd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      for (;;) try { writeSync(wfd, Buffer.alloc(4096, 120)); } catch { break; }
    }
    const ch = spawn(process.execPath, ["--no-install", rtScript, scratch], { stdio: ["pipe", "pipe", wfd] });
    if (typeof wfd === "number") closeSync(wfd);
    let out = "", err = "";
    const end = setTimeout(() => ch.kill("SIGKILL"), 10_000);
    ch.stdout!.on("data", (d) => { out += d; if (errMode === "full" && out.includes("\n")) ch.kill("SIGKILL"); });
    if (errMode === "closed") ch.stderr!.destroy(); else if (errMode === "read") ch.stderr!.on("data", (d) => { err += d; });
    ch.stdin!.end();
    ch.on("close", (status, signal) => { clearTimeout(end); if (rfd >= 0) closeSync(rfd); done({ status, signal, out, err }); });
  });
  chmodSync(held, 0o555);
  let named, closed, full;
  try { named = await runRemove("read"); closed = await runRemove("closed"); full = await runRemove("full"); } finally { chmodSync(held, 0o700); }
  check("a temp folder that cannot be removed: removeTemp does not throw (a cleanup never replaces the operation's result or its error), leaves it and names it on stderr",
    named.status === 0 && named.out.includes('"thrown":null') && existsSync(scratch) && named.err.includes(scratch), named);
  check("  with the stderr reader closed, the note does not end the process: the result still reaches stdout and it exits 0",
    closed.status === 0 && closed.out.includes('"thrown":null'), closed);
  check("  with stderr a full pipe nobody reads, the note does not block the process: the result still reaches stdout",
    full.out.includes('"thrown":null'), { ...full, out: full.out.slice(0, 200) });
  // scopes and embedSubtitles end with that cleanup too: an ffmpeg that writes its temp, makes the folder read-only (as Windows holds a file
  // a moment after its writer exited) and fails leaves the operation's own error, not the cleanup's, and the temp stays
  const realFf = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim(), lockBin = join(tmp, "lock-bin");
  mkdirSync(lockBin);
  writeFileSync(join(lockBin, "ffmpeg"), `#!/bin/sh\n[ "$1" = -version ] && exec ${JSON.stringify(realFf)} "$@"\nfor a; do case "$a" in *.part-*) : > "$a"; d=$(dirname "$a");; esac; done\nchmod 555 "$d"\necho boom >&2\nexit 1\n`);
  chmodSync(join(lockBin, "ffmpeg"), 0o755);
  const { scopes } = await import("../src/scopes.ts"), { embedSubtitles } = await import("../src/subtitles.ts");
  for (const [name, code, run] of [
    ["scopes", "scopes_failed", (d: string) => scopes(Buffer.from("x"), join(d, "s.png"))],
    ["embedSubtitles", "encode_failed", (d: string) => { writeFileSync(join(d, "v.mp4"), "x"); return embedSubtitles(join(d, "v.mp4"), [{ start: 0, end: 1, text: "x", clip: "c" }]); }],
  ] as const) {
    const d = join(tmp, `lock-${name}`), path0 = process.env.PATH;
    mkdirSync(d);
    let err: any;
    process.env.PATH = `${lockBin}${delimiter}${path0}`;
    try { await run(d); } catch (e) { err = e; } finally { process.env.PATH = path0; chmodSync(d, 0o700); }
    const left = readdirSync(d).filter((f) => f.includes(".part-"));
    check(`${name}: a temp its ffmpeg left that cannot be removed keeps the operation's own error (${code}); the temp stays`,
      err?.code === code && left.length > 0, { code: err?.code, message: err?.message, left });
  }
}

{ // a stopping MCP server removes the temps of renders whose own cleanup has not run (removeLiveTemps), and only those: a temp its removeTemp
  // removed is no longer listed, so a file made at that name later (a committed output is renamed away from its part name) is not touched
  const listed = join(tmp, "live-listed"), done = join(tmp, "live-done");
  S.liveTemp(listed); S.liveTemp(done);
  mkdirSync(listed); writeFileSync(done, "part");
  await S.removeTemp(done);
  writeFileSync(done, "made again after its own cleanup");
  S.removeLiveTemps(Date.now());
  check("removeLiveTemps removes a listed temp whose own cleanup has not run, and leaves one its removeTemp already removed",
    !existsSync(listed) && existsSync(done), { listed: existsSync(listed), done: existsSync(done) });
  rmSync(done, { force: true });
}

{ // a temp that is busy for a moment (EBUSY twice, as Windows holds a file after its writer exited) is retried and removed, with no note.
  // The busy rmSync is put in place by a preload, before any module imports node:fs, so safe-write's own import sees it
  const busyPre = join(tmp, "busy-preload.ts"), busyMain = join(tmp, "busy-main.ts"), target = join(tmp, "busy-temp");
  writeFileSync(busyPre, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), rm = fs.rmSync, target = process.env.BUSY_TARGET;
globalThis.busyCalls = 0;
fs.rmSync = (p, o) => { if (p === target && ++globalThis.busyCalls <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return rm(p, o); };
`);
  writeFileSync(busyMain, `import { existsSync, mkdirSync } from "node:fs";
import { removeTemp } from ${JSON.stringify(join(import.meta.dir, "../src/safe-write.ts"))};
const target = process.env.BUSY_TARGET;
mkdirSync(target, { recursive: true });
const t0 = performance.now();
await removeTemp(target);
process.stdout.write(JSON.stringify({ calls: globalThis.busyCalls, gone: !existsSync(target), ms: Math.round(performance.now() - t0) }));
`);
  const r = spawnSync(process.execPath, ["--no-install", "--preload", busyPre, busyMain], { encoding: "utf8", env: { ...process.env, BUSY_TARGET: target } });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("removeTemp retries a temp that is busy twice: removed on the third try after the 50 and 100 ms waits, with nothing on stderr",
    j?.calls === 3 && j.gone && j.ms >= 140 && r.stderr === "", { j, status: r.status, err: r.stderr.slice(-300) });
}

{ // a refused rename whose target also cannot be inspected (Windows: replacing and reading the attributes of a protected file both EPERM): the
  // directory probe is best effort, so the rename's own error stays and is reported as not_writable, not lost to the probe's error.
  // The stubs are put in place by a preload, before safe-write imports node:fs
  const denyPre = join(tmp, "deny-preload.ts"), denyMain = join(tmp, "deny-main.ts"), target = join(tmp, "deny-target.md");
  writeFileSync(denyPre, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), rename = fs.renameSync, lstat = fs.lstatSync, target = process.env.DENY_TARGET;
const deny = (call, p) => Object.assign(new Error("EPERM: operation not permitted, " + call + " '" + p + "'"), { code: "EPERM", path: p });
fs.renameSync = (a, b) => { if (b === target) throw deny("rename", b); return rename(a, b); };
fs.lstatSync = (p, o) => { if (p === target) throw deny("lstat", p); return lstat(p, o); };
`);
  writeFileSync(denyMain, `import { writeFileSync } from "node:fs";
import { commit } from ${JSON.stringify(join(import.meta.dir, "../src/safe-write.ts"))};
const target = process.env.DENY_TARGET, part = target + ".part";
writeFileSync(target, "old"); writeFileSync(part, "new");
try { commit(part, target); process.stdout.write(JSON.stringify({ ok: true })); }
catch (e) { process.stdout.write(JSON.stringify({ code: e.code, message: e.message })); }
`);
  const r = spawnSync(process.execPath, ["--no-install", "--preload", denyPre, denyMain], { encoding: "utf8", env: { ...process.env, DENY_TARGET: target } });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("commit: a refused rename onto a target that cannot be inspected either is not_writable, not the probe's error",
    j?.code === "not_writable" && /cannot write in/.test(j.message ?? ""), { j, status: r.status, err: r.stderr.slice(-300) });
}

{ // settled (tests/harness.ts), which every suite's final removeTmp goes through: a busy error is retried, any other one is thrown at once
  const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
  let busy = 0, other = 0, always = 0;
  const got = await settled(() => ++busy <= 2 ? fail("EBUSY") : "ok");
  const enoent = await settled(() => { other++; return fail("ENOENT"); }).catch((e) => e.code);
  const t0 = performance.now(), last = await settled(() => { always++; return fail("EPERM"); }).catch((e) => e.code), ms = performance.now() - t0;
  check("settled: busy twice is returned on the third try; ENOENT is thrown on the first; EPERM on every try is thrown after 41 tries (about 2 s)",
    got === "ok" && busy === 3 && enoent === "ENOENT" && other === 1 && last === "EPERM" && always === 41 && ms >= 1900, { busy, other, always, ms });
}

if (process.platform !== "win32" && process.getuid?.() !== 0) { // removeTmp, every suite's last step: a tmp dir it cannot empty (a read-only folder, as a copy of a locked
  // test env left one) fails naming the entry left and its folder's mode, not only the root's bare error (ENOTEMPTY on macOS, EACCES on Linux)
  const d = join(tmp, "rm-blocked"), ro = join(d, "a", "ro");
  mkdirSync(ro, { recursive: true }); writeFileSync(join(ro, "f"), "x"); chmodSync(ro, 0o555);
  const msg = await removeTmp(d).then(() => "removed", (e) => String(e.message));
  chmodSync(ro, 0o755);
  check("removeTmp: a tmp dir it cannot empty fails naming the file left and its folder's mode", msg.startsWith(`could not remove the tmp dir ${d} (`) && msg.includes(`${join(ro, "f")} (folder mode 555)`), { msg });
}

{ // another process reading the file a write replaces (the UI server, a second agent): Windows refuses a rename onto a file that is open (EPERM)
  // for as long as it is held, so the replace is retried for a bounded time, then refused with not_writable; POSIX replaces an open file at once.
  // Either way the old content stays whole until the new one is in place, and no part file is left (ui.ts "6 writers ..." lost an edit to this)
  const dir = join(tmp, "held"), file = join(dir, "project.json");
  mkdirSync(dir);
  const hold = (ms: number) => new Promise<ReturnType<typeof spawn>>((res) => {
    const p = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const fd = fs.openSync(${JSON.stringify(file)}, "r"); process.stdout.write("held"); setTimeout(() => fs.closeSync(fd), ${ms});`], { stdio: ["ignore", "pipe", "inherit"] });
    p.stdout!.once("data", () => res(p));
  });
  const win = process.platform === "win32", only = () => readdirSync(dir).join() === "project.json";
  writeFileSync(file, "old");
  const short = await hold(500);
  const c1 = await code(() => S.writeFile(file, "new"));
  const got1 = readFileSync(file, "utf8"), clean1 = only();
  short.kill();
  check("a file another process holds open for 0.5 s is replaced once it lets go (retried on Windows, at once elsewhere), no part file left",
    c1 === "ok" && got1 === "new" && clean1, { c1, got1, left: readdirSync(dir) });
  writeFileSync(file, "old");
  const long = await hold(20_000), t0 = performance.now();
  const c2 = await code(() => S.writeFile(file, "new")), ms = Math.round(performance.now() - t0);
  const got2 = readFileSync(file, "utf8"), clean2 = only();
  long.kill();
  check(win ? "a file held open past the retry time: not_writable after about 5 s, the old content whole, no part file left"
    : "a file held open: replaced at once, no part file left",
    win ? c2 === "not_writable" && ms >= 4500 && ms < 9000 && got2 === "old" && clean2 : c2 === "ok" && got2 === "new" && ms < 1000 && clean2, { c2, ms, got2, left: readdirSync(dir) });
}

{ // commit on win32 when renameSync keeps failing with EBUSY past the retry deadline: mapped to EditError not_writable (never raw EBUSY -> internal).
  // Verified via preload stubs + Object.defineProperty(process, "platform", { value: "win32" }) so it runs deterministically on every OS.
  const ebusyPre = join(tmp, "ebusy-preload.ts"), ebusyMain = join(tmp, "ebusy-main.ts"), target = join(tmp, "ebusy-target.json");
  writeFileSync(ebusyPre, `import { createRequire } from "node:module";
Object.defineProperty(process, "platform", { value: "win32" });
const fs = createRequire(import.meta.url)("node:fs"), rename = fs.renameSync, target = process.env.EBUSY_TARGET;
globalThis.ebusyCalls = 0;
fs.renameSync = (a, b) => { if (b === target) { globalThis.ebusyCalls++; throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY", path: b }); } return rename(a, b); };
`);
  writeFileSync(ebusyMain, `import { writeFileSync } from "node:fs";
import { EditError } from ${JSON.stringify(join(import.meta.dir, "../src/model.ts"))};
import { commit } from ${JSON.stringify(join(import.meta.dir, "../src/safe-write.ts"))};
const target = process.env.EBUSY_TARGET, part = target + ".part";
writeFileSync(target, "old"); writeFileSync(part, "new");
try { commit(part, target); process.stdout.write(JSON.stringify({ ok: true })); }
catch (e) { process.stdout.write(JSON.stringify({ code: e.code, isEdit: e instanceof EditError, hint: e.hint, calls: globalThis.ebusyCalls })); }
`);
  const r = spawnSync(process.execPath, ["--no-install", "--preload", ebusyPre, ebusyMain], { encoding: "utf8", env: { ...process.env, EBUSY_TARGET: target } });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("commit: EBUSY past the Windows retry deadline is EditError not_writable (not raw EBUSY)",
    j?.isEdit === true && j.code === "not_writable" && j.calls > 1 && /close any program/.test(j.hint ?? ""), { j, status: r.status, err: r.stderr.slice(-300) });
}

{ // history() is read-only: calling it while save() has moved .agentcut/history/redo aside does not recreate redo/, so rollback on a failed save
  // restores the redo entry intact (Devin #102 comment 4768106146).
  const p = await project("redo-readonly");
  await applyLatest(p, [{ op: "add_marker", t: 1, label: "m1" }]);
  const proj = api.openProject(p);
  const rev = proj.load().revision!;
  await proj.undo(1, rev, "zed");
  check("redo-readonly setup: one redo entry before save", proj.history().redo.length === 1);
  const pre = join(tmp, "redo-ro-preload.ts"), main = join(tmp, "redo-ro-main.ts");
  writeFileSync(pre, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), rename = fs.renameSync, projFile = process.env.PROJ_FILE;
let called = false;
fs.renameSync = (a, b) => {
  if (b === projFile) {
    if (!called) { called = true; globalThis.onProjectWrite?.(); }
    throw Object.assign(new Error("EPERM: busy"), { code: "EPERM", path: b });
  }
  return rename(a, b);
};
`);
  writeFileSync(main, `import { existsSync } from "node:fs";
import { join } from "node:path";
import { Project } from ${JSON.stringify(join(import.meta.dir, "../src/project.ts"))};
const root = process.env.PROJ_ROOT;
const proj = new Project(root);
let redoDirDuringWrite = false;
globalThis.onProjectWrite = () => {
  proj.history();
  redoDirDuringWrite = existsSync(join(root, ".agentcut", "history", "redo"));
};
let errCode = "";
try {
  const tl = proj.load();
  await proj.save(tl, "blocked", "zed");
} catch (e) { errCode = e.code ?? e.message; }
const after = proj.history();
process.stdout.write(JSON.stringify({ errCode, redoDirDuringWrite, redoAfter: after.redo.length }));
`);
  const r = spawnSync(process.execPath, ["--no-install", "--preload", pre, main], {
    encoding: "utf8", env: { ...process.env, PROJ_ROOT: p, PROJ_FILE: join(p, "project.json") },
  });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("history() during a blocked save does not recreate redo/, so rollback keeps redo entries intact",
    j?.errCode === "not_writable" && j.redoDirDuringWrite === false && j.redoAfter === 1, { j, status: r.status, err: r.stderr.slice(-300) });
}

console.log("history: why");
{
  const p = await project("why"), rev = async () => (await api.info(p)).revision;
  await applyLatest(p, [{ op: "add_marker", t: 1 }], { why: "  the hook was late  " });
  await applyLatest(p, [{ op: "add_marker", t: 2 }]);
  const h0 = api.history(p).undo.slice(-2) as any[];
  check("an explicit why is stored trimmed and listed by history; an edit without one lists none", h0[0].why === "the hook was late" && h0[1].why === undefined && !("why" in h0[1]), h0);
  const u: any = await undoLatest(p, 2);
  check("undo reports each entry's why", u.undone[0].why === undefined && u.undone[1].why === "the hook was late", u.undone);
  check("  and the redo stack keeps it", (api.history(p).redo as any[]).some((e) => e.why === "the hook was late"), api.history(p).redo);
  const r: any = await redoLatest(p, 2);
  check("redo reports it again and the undo stack lists it", r.redone.some((e: any) => e.why === "the hook was late") && (api.history(p).undo as any[]).some((e) => e.why === "the hook was late"), r.redone);
  const n = api.history(p).undo.length, before = await rev();
  for (const [what, why] of [["empty", ""], ["blank", "   "], ["not text", 5], ["with a line break", "a\nb"], ["too long", "x".repeat(501)]] as const) {
    const c = await code(() => applyLatest(p, [{ op: "add_marker", t: 3 }], { why: why as any }));
    check(`a why that is ${what} is bad_value and saves nothing`, c === "bad_value" && api.history(p).undo.length === n && (await rev()) === before, { c });
  }
  const emoji = await code(() => applyLatest(p, [{ op: "add_marker", t: 3.5 }], { why: "keep the ❤️‍🔥 beat, שלום\u200F" }));
  check("a why with a joined emoji and a direction mark is kept; a bell or a lone surrogate is bad_value", emoji === "ok" && (api.history(p).undo.at(-1) as any).why === "keep the ❤️‍🔥 beat, שלום\u200F"
    && (await code(() => applyLatest(p, [{ op: "add_marker", t: 3.6 }], { why: "a\u0007b" }))) === "bad_value" && (await code(() => applyLatest(p, [{ op: "add_marker", t: 3.7 }], { why: "a\ud800b" }))) === "bad_value", emoji);
  { // the text the program makes (a finding's message, a clip id) is cleaned into a valid why: what the review Fix button sends
    const { cleanWhy } = await import("../src/why.ts"), { checkWhy } = await import("../src/project.ts");
    const messy = "text \"❤️‍🔥\u0007\" is\n too\tshort \ud800" + "😀".repeat(600), c = cleanWhy(messy)!;
    check("cleanWhy drops control characters and lone surrogates, keeps joined emoji, cuts at 500 code points without splitting a pair, and the result passes checkWhy",
      c.includes("❤️‍🔥") && !/[\p{Cc}\p{Cs}]/u.test(c) && [...c].length === 500 && c.endsWith("…") && checkWhy(c) === c && cleanWhy(" \n\u0007 ") === undefined, c.slice(0, 60));
  }
  check("a why of exactly 500 characters is kept", (await code(() => applyLatest(p, [{ op: "add_marker", t: 4 }], { why: "y".repeat(500) }))) === "ok" && (api.history(p).undo.at(-1) as any).why.length === 500);
}

if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log(failures() ? `\n${failures()} check(s) failed` : "\nall write checks passed");
process.exit(failures() ? 1 : 0);
