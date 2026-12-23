// Importing many files at once: a local folder's plan and import (duplicates, files already in the project, unsupported files named, no overwrite,
// one batch at the revision read, a conflict changes nothing), and a public Google Drive folder through a mocked transport (never the network):
// nested folders, a folder that fails, redirects kept to Drive's hosts, size limits, Drive's confirmation page, a Docs file, cancel and resume.
// Run: bun tests/ingest.ts [--keep]          (needs ffmpeg on PATH)
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, undoLatest, check, failures, ff, makeTmp, removeTmp, runCli } from "./harness.ts";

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

// ---------------------------------------------------------------- Google Drive, mocked
const ROOT = "1dXHMtnc8Hjd4p2MxyerlVMVaVQb-EcND", SUB = "10oIkKMCxrhwXJFB_QyNMnhL7IFTRC_He", BAD = "1BadFolderXXXXXXXXXXXXXXXXXXXXXXX";
const FOLDER = "application/vnd.google-apps.folder";
const pngBytes = readFileSync(join(src, "b.png")), wavBytes = readFileSync(join(sub, "c.wav"));
const entry = (id: string, parent: string, name: string, mime: string, size: number | null) => { const e: any[] = Array(30).fill(null); Object.assign(e, { 0: id, 1: [parent], 2: name, 3: mime, 13: size }); return e; };
const page = (entries: any[][], more = false) => {
  const js = JSON.stringify([entries, more ? "token" : null, null, null, []]).replace(/[\[\]"]/g, (c) => "\\x" + c.charCodeAt(0).toString(16)).replace(/\//g, "\\/");
  return `<html><script nonce="x">window['_DRIVE_ivd'] = '${js}';if (window['_DRIVE_ivdc']) {window['_DRIVE_ivdc']();}</script></html>`;
};
const files: Record<string, { name: string; bytes: Buffer; size?: number; html?: boolean; redirect?: string }> = {
  "1PngFileAAAAAAAAAAAAAAAAAAAAAAAA": { name: "Mimi ảnh 1.png", bytes: pngBytes },
  "1WavFileBBBBBBBBBBBBBBBBBBBBBBBB": { name: "../../evil.wav", bytes: wavBytes },
  "1BigFileCCCCCCCCCCCCCCCCCCCCCCCC": { name: "huge.mov", bytes: Buffer.alloc(300_000) },
  "1ConfirmDDDDDDDDDDDDDDDDDDDDDDDD": { name: "scan.mov", bytes: Buffer.from("<html>confirm</html>"), html: true },
  "1AwayEEEEEEEEEEEEEEEEEEEEEEEEEEE": { name: "away.png", bytes: pngBytes, redirect: "https://evil.example.com/x.png" },
  "1HopFFFFFFFFFFFFFFFFFFFFFFFFFFFF": { name: "hop.png", bytes: pngBytes, redirect: "https://drive.usercontent.google.com/download?id=1PngFileAAAAAAAAAAAAAAAAAAAAAAAA&export=download" },
};
const folders: Record<string, any[][]> = {
  [ROOT]: [entry(SUB, ROOT, "Video", FOLDER, null), entry(BAD, ROOT, "Private", FOLDER, null), entry("1DocGGGGGGGGGGGGGGGGGGGGGGGGGGGG", ROOT, "notes", "application/vnd.google-apps.document", null),
    entry("1TxtHHHHHHHHHHHHHHHHHHHHHHHHHHHH", ROOT, "readme.txt", "text/plain", 5), entry("1OtherIIIIIIIIIIIIIIIIIIIIIIIIII", "1SomeoneElsesJJJJJJJJJJJJJJJJJJJ", "stray.png", "image/png", 3),
    ...Object.entries(files).filter(([id]) => id !== "1WavFileBBBBBBBBBBBBBBBBBBBBBBBB").map(([id, f]) => entry(id, ROOT, f.name, "image/png", f.size ?? f.bytes.length))],
  [SUB]: [entry("1WavFileBBBBBBBBBBBBBBBBBBBBBBBB", SUB, files["1WavFileBBBBBBBBBBBBBBBBBBBBBBBB"].name, "audio/wav", wavBytes.length)],
};
const log: string[] = [];
let gate: Promise<void> | null = null, inflight = 0, peak = 0;
const mock: any = async (url: string, init: any) => {
  log.push(url);
  if (init.redirect !== "manual" || init.headers.cookie || init.credentials) throw new Error("the transport was asked to follow redirects or send cookies");
  const u = new URL(url);
  if (u.hostname === "drive.google.com") {
    const id = /\/drive\/folders\/([^/]+)$/.exec(u.pathname)?.[1] ?? "";
    if (id === BAD) return new Response("nope", { status: 404 });
    if (id === ROOT && u.searchParams.get("hop") === null && log.filter((l) => l.endsWith(ROOT)).length === 1) return new Response(null, { status: 302, headers: { location: `/drive/folders/${ROOT}?hop=1` } });
    return folders[id] ? new Response(page(folders[id], id === SUB), { headers: { "content-type": "text/html" } }) : new Response("?", { status: 404 });
  }
  if (u.hostname === "drive.usercontent.google.com") {
    const f = files[u.searchParams.get("id") ?? ""];
    if (!f) return new Response("?", { status: 404 });
    if (f.redirect && !u.searchParams.has("hopped")) return new Response(null, { status: 302, headers: { location: f.redirect } });
    if (gate && f.name.endsWith(".wav")) await gate; // the sound waits: the picture is downloaded before the cancel
    inflight++; peak = Math.max(peak, inflight);
    await new Promise((ok) => setTimeout(ok, 30));
    inflight--;
    return new Response(f.bytes, { headers: { "content-type": f.html ? "text/html; charset=utf-8" : "application/octet-stream", "content-length": String(f.bytes.length) } });
  }
  throw new Error(`the transport was asked for ${u.hostname}`);
};
{
  const D = join(tmp, "drive-proj");
  api.create(D, { width: 320, height: 180, fps: 24 });
  check("a Drive plan without allow_network is network_not_allowed and fetches nothing", await code(api.importPlan(D, { drive: ROOT, fetch: mock })) === "network_not_allowed" && log.length === 0);
  check("  a link that is not a Drive folder is bad_value, before any fetch", ["https://evil.example.com/drive/folders/" + ROOT, "http://drive.google.com/drive/folders/" + ROOT, "https://drive.google.com/file/d/" + ROOT + "/view", "x"].every((l) => { try { ING.driveFolderId(l); return false; } catch (e: any) { return e.code === "bad_value"; } }) && log.length === 0);
  const plan: any = await api.importPlan(D, { drive: `https://drive.google.com/drive/folders/${ROOT}?usp=sharing`.replace("?usp=sharing", ""), allowNetwork: true, fetch: mock });
  const by = (n: string) => plan.items.find((i: any) => i.name === n);
  check("a Drive plan reads the folder and its subfolders (a redirect inside Drive is followed)", by("Video/../../evil.wav")?.status === "new" && by("Mimi ảnh 1.png")?.status === "new" && log.some((l) => l.includes("hop=1")), plan.items.map((i: any) => [i.name, i.status]));
  check("  a subfolder Drive refuses is failed with the reason, the rest is planned", by("Private")?.status === "failed" && /404/.test(by("Private").reason), by("Private"));
  check("  a Google Docs file and a text file are unsupported with the reason", /Google Docs/.test(by("notes")?.reason) && by("readme.txt")?.status === "unsupported", [by("notes"), by("readme.txt")]);
  check("  an entry of another folder is not listed", !by("stray.png"));
  check("  a folder Drive says has more files than its page shows is named in truncated", plan.truncated?.includes("Video"), plan.truncated);
  check("  only drive.google.com and drive.usercontent.google.com were asked, with redirect manual and no cookie", log.every((l) => /^https:\/\/drive\.google\.com\//.test(l)), log);
  const html = page(folders[ROOT]).replace("\\x5b", "\\q");
  check("a listing with an escape that is not JSON's is drive_unreadable, never run", (() => { try { ING.parseDriveFolder(html, ROOT); return false; } catch (e: any) { return e.code === "drive_unreadable"; } })());
  check("a page with no listing (a private folder) is drive_unreadable", (() => { try { ING.parseDriveFolder("<html>sign in</html>", ROOT); return false; } catch (e: any) { return e.code === "drive_unreadable"; } })());

  process.env.AGENTCUT_DRIVE_MAX_MB = "0.2"; // huge.mov (300 KB) is past it, the others are not
  let r: any;
  try { r = await api.importFiles(D, { drive: ROOT, allowNetwork: true, fetch: mock, revision: 0, author: "test" }); } finally { delete process.env.AGENTCUT_DRIVE_MAX_MB; }
  const st = (n: string) => r.items.find((i: any) => i.name === n);
  check("the Drive import downloads into media/ under a safe name and imports in one batch", r.revision === 1 && st("Mimi ảnh 1.png").status === "imported" && st("Video/../../evil.wav").status === "imported"
    && existsSync(join(D, "media", "Mimi ảnh 1.png")) && existsSync(join(D, "media", "_.._evil.wav")) && !existsSync(join(tmp, "evil.wav")), r.items.map((i: any) => [i.name, i.status, i.reason]));
  check("  a redirect inside Drive is followed; one to another host is refused (drive_refused) and nothing of it lands",
    st("hop.png").status === "imported" && st("away.png").status === "failed" && /evil\.example\.com/.test(st("away.png").reason) && !log.some((l) => l.includes("evil.example.com")), [st("hop.png"), st("away.png")]);
  check("  a file past AGENTCUT_DRIVE_MAX_MB is failed too_large, nothing of it written", st("huge.mov").status === "failed" && /larger than/.test(st("huge.mov").reason) && !existsSync(join(D, "media", "huge.mov")), st("huge.mov"));
  check("  Drive's confirmation page is not answered: the file is failed with the reason", st("scan.mov").status === "failed" && /confirm/.test(st("scan.mov").reason) && !existsSync(join(D, "media", "scan.mov")), st("scan.mov"));
  check("  at most 2 downloads run at once", peak === 2, peak);
  check("  no scratch is left in .agentcut/tmp", !existsSync(join(D, ".agentcut", "tmp")) || readdirSync(join(D, ".agentcut", "tmp")).length === 0, existsSync(join(D, ".agentcut", "tmp")) ? readdirSync(join(D, ".agentcut", "tmp")) : []);

  // cancel mid-download, then resume: the finished downloads are not fetched again
  const E = join(tmp, "drive-cancel");
  api.create(E, { width: 320, height: 180, fps: 24 });
  let open!: () => void;
  gate = new Promise((ok) => { open = ok; });
  const ctl = new AbortController(), n0 = log.length;
  const running = api.importFiles(E, { drive: ROOT, allowNetwork: true, fetch: mock, revision: 0, author: "test", select: ["Mimi ảnh 1.png", "Video/../../evil.wav"], signal: ctl.signal });
  for (let i = 0; i < 100 && !existsSync(join(E, "media", "Mimi ảnh 1.png")); i++) await new Promise((ok) => setTimeout(ok, 20));
  ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
  open(); gate = null;
  check("a cancelled Drive import ends aborted and imports nothing", (await code(running)) === "aborted" && (await rev(E)) === 0);
  const after: any = await api.importPlan(E, { drive: ROOT, allowNetwork: true, fetch: mock });
  const kept = after.items.filter((i: any) => i.status === "downloaded").map((i: any) => i.name);
  const r2: any = await api.importFiles(E, { drive: ROOT, allowNetwork: true, fetch: mock, revision: 0, author: "test", select: ["Mimi ảnh 1.png", "Video/../../evil.wav"] });
  const fetched = log.slice(n0).filter((l) => l.includes("usercontent"));
  check("  the picture downloaded before the cancel stays in media/ and the next plan lists it as downloaded", kept.length === 1 && kept[0] === "Mimi ảnh 1.png", after.items.map((i: any) => [i.name, i.status]));
  check("  the resumed import fetches only the sound again and imports both", r2.imported === 2 && fetched.filter((l) => l.includes("1PngFile")).length === 1 && fetched.filter((l) => l.includes("1WavFile")).length === 2, { kept, fetched });
  const last: any = await api.importPlan(E, { drive: ROOT, allowNetwork: true, fetch: mock });
  check("  a plan after the import lists them in_project", last.items.filter((i: any) => i.status === "in_project").length === 2, { items: last.items.map((i: any) => [i.name, i.status]), media: readdirSync(join(E, "media")), r2: r2.items.map((i: any) => [i.name, i.status, i.media]) });
  // a name and a length are not an identity: two Drive files of the same name and size, and a local file put where a download was
  {
    const F = join(tmp, "drive-same"), R2 = "1SameFolderKKKKKKKKKKKKKKKKKKKKK", R3 = "1SameFolderLLLLLLLLLLLLLLLLLLLLL", IA = "1SameFileAAAAAAAAAAAAAAAAAAAAAAAA", IB = "1SameFileBBBBBBBBBBBBBBBBBBBBBBBB";
    api.create(F, { width: 320, height: 180, fps: 24 });
    const bytesA = Buffer.from(pngBytes), bytesB = Buffer.from(pngBytes); bytesB[bytesB.length - 5] ^= 0xff; // the same length, other bytes
    files[IA] = { name: "same.png", bytes: bytesA }; files[IB] = { name: "same.png", bytes: bytesB };
    folders[R2] = [entry(IA, R2, "same.png", "image/png", bytesA.length)]; folders[R3] = [entry(IB, R3, "same.png", "image/png", bytesB.length)];
    const pl = (root: string) => api.importPlan(F, { drive: root, allowNetwork: true, fetch: mock }).then((x: any) => x.items[0]);
    const first: any = await api.importFiles(F, { drive: R2, allowNetwork: true, fetch: mock, revision: 0, author: "test" });
    const second: any = await pl(R3);
    check("a Drive file with the name and size of one already in media/ but another Drive id is new, not 'downloaded'", first.imported === 1 && second.status === "new" && !second.media, second);
    const r3: any = await api.importFiles(F, { drive: R3, allowNetwork: true, fetch: mock, revision: 1, author: "test" });
    check("  its own bytes land beside the first, which is untouched", r3.imported === 1 && readFileSync(join(F, "media", "same.png")).equals(bytesA) && readFileSync(join(F, "media", "same-1.png")).equals(bytesB), readdirSync(join(F, "media")));
    check("  each Drive file is still recognised as its own (the plan says in_project for both)", (await pl(R2)).status === "in_project" && (await pl(R3)).status === "in_project");
    const G = join(tmp, "drive-local");
    api.create(G, { width: 320, height: 180, fps: 24 });
    mkdirSync(join(G, "media"), { recursive: true }); writeFileSync(join(G, "media", "same.png"), bytesB); // a local file put where Drive's file would go: same name, same length
    const local: any = await api.importPlan(G, { drive: R2, allowNetwork: true, fetch: mock }).then((x: any) => x.items[0]);
    const done: any = await api.importFiles(G, { drive: R2, allowNetwork: true, fetch: mock, revision: 0, author: "test" });
    check("a local file with a Drive file's name and length is not taken for it: the plan says new, the download lands beside it, the local file keeps its bytes", local.status === "new" && done.imported === 1 && readFileSync(join(G, "media", "same.png")).equals(bytesB) && readFileSync(join(G, "media", "same-1.png")).equals(bytesA), { local, media: readdirSync(join(G, "media")) });
    const H = join(tmp, "drive-edit");
    api.create(H, { width: 320, height: 180, fps: 24 });
    await api.importFiles(H, { drive: R2, allowNetwork: true, fetch: mock, revision: 0, author: "test" });
    await undoLatest(H, 1);
    writeFileSync(join(H, "media", "same.png"), bytesB); // the downloaded file replaced by other bytes of the same length
    const swapped: any = (await api.importPlan(H, { drive: R2, allowNetwork: true, fetch: mock })).items[0];
    check("a downloaded file replaced afterwards by other bytes of the same length is no longer 'downloaded': it is fetched again, beside it", swapped.status === "new", swapped);
  }
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
