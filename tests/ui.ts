// Web UI + project concurrency: revision conflicts across processes, no lost edits under parallel writers, HTTP endpoints,
// SSE live sync for edits made by another process, path-traversal / host guards.
// Run: bun tests/ui.ts            (needs ffmpeg on PATH)
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, cpSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { gunzipSync } from "node:zlib";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { containmentProblem, spawnsChromeDirectly } from "./chrome.ts";
import { applyLatest, check, cliEnv, failures, ff, isAlive, makeTmp, probeJson, removeTmp, rewriteInPlace, settled, sleep, SRC_CLI, undoLatest, until } from "./harness.ts";

const cliAsync = (args: (string | number)[]) => new Promise<any>((ok) => {
  const ch = spawn(SRC_CLI[0], [...SRC_CLI.slice(1), ...args.map(String)], { env: cliEnv("ui-test") });
  let out = "";
  ch.stdout.on("data", (c) => (out += c));
  ch.on("close", () => { try { ok(JSON.parse(out)); } catch { ok({ ok: false, raw: out }); } });
});

const tmp = makeTmp("ui");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
mkdirSync(join(tmp, "cache", "models", "u2netp"), { recursive: true }); writeFileSync(join(tmp, "cache", "models", "u2netp", "u2netp.onnx"), ""); // the default matte model is cached
const api = await import("./author-api.ts");
const { startUi } = await import("../src/ui.ts");
const { playName } = await import("../src/preview-names.ts");
const { JOBS_KEPT } = await import("../src/jobs.ts");
const dir = join(tmp, "proj"), media = join(tmp, "media");
mkdirSync(media);
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", join(media, "a.mp4"));
ff("-f", "lavfi", "-i", "color=c=green:size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", join(media, "b.mp4"));
ff("-f", "lavfi", "-i", "mandelbrot=size=320x240", "-frames:v", "1", join(media, "p.jpg"));
// the fixtures a row sets up from outside are not about concurrency: they read the project's revision (info) and apply at it. The rows about revisions, conflicts and the page pass theirs by hand.
const made = api.create(dir, { preset: "square" });
await api.apply(dir, [
  { op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2 },
  { op: "add_clip", track: "main", src: join(media, "p.jpg"), duration: 1, transition: "crossfade" },
  { op: "add_clip", track: "text", text: "Hi", attach_to: "main#0", offset: 0.2, duration: 1 },
], { revision: made.revision });

// ---------------------------------------------------------------- concurrency across processes
console.log("concurrency");
const r0 = (await api.info(dir)).revision as number;
const stale = await cliAsync(["-p", dir, "op", "add_marker", "t=1", `--revision`, r0 - 1]);
check("stale --revision from another process -> conflict", stale.ok === false && stale.error.code === "conflict" && stale.error.revision === r0, stale);
check("conflict changed nothing", (await api.info(dir)).revision === r0);
const N = 6;
const marker = (i: number) => ["op", "add_marker", `t=${i + 1}`, `label=m${i}`];
const par = await Promise.all(Array.from({ length: N }, (_, i) => cliAsync(["-p", dir, ...marker(i), "--revision", r0])));
check(`${N} parallel writers at one revision: one applies, the others are conflicts that name who changed what`,
  par.filter((x) => x.ok).length === 1 && par.filter((x) => !x.ok).every((x) => x.error.code === "conflict" && x.error.message.includes('"ui-test" add_marker')), par);
// the agent's protocol after a conflict: read the revision again, resend. Writers racing on the project lock never lose an edit.
const resend = async (i: number) => { for (;;) { const now = await cliAsync(["-p", dir, "info"]), r = await cliAsync(["-p", dir, ...marker(i), "--revision", now.revision]); if (r.ok || r.error.code !== "conflict") return r; } };
const again = await Promise.all(par.flatMap((x, i) => (x.ok ? [] : [resend(i)])));
const tl = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
const labels = new Set(tl.markers.map((m: any) => m.label));
check(`${N} writers that resend after a conflict: every edit kept`, again.every((x) => x.ok) && Array.from({ length: N }, (_, i) => `m${i}`).every((l) => labels.has(l)), { again, markers: tl.markers });
check("revision advanced once per write", tl.revision === r0 + N, tl.revision);
const und = await cliAsync(["-p", dir, "undo", "--revision", r0]);
check("stale undo -> conflict", und.ok === false && und.error.code === "conflict", und);

// ---------------------------------------------------------------- HTTP server
console.log("server");
for (const port of [99999, -1, 4810.5]) { // a port is a whole number from 0 to 65535: refused before anything listens
  const r: any = await startUi(dir, { port }).catch((e: any) => e);
  r.server?.close();
  check(`ui port ${port} is bad_value naming the range`, r.code === "bad_value" && /0 to 65535/.test(r.message), r.message ?? "started");
}
const ui = await startUi(dir, { port: 0 });
const base = ui.url.replace(/\/$/, "");
// `text` is a raw JSON body (possibly empty or malformed); `port` aims at another ui server
// every request opens its own connection (agent: false): a pooled one can sit idle past the server's keep-alive timeout (5 s) while a blocking
// call holds this process (the stand-in host build, 7 s on a Windows runner), and the server has closed it by the time a request is written on it: ECONNRESET
const raw = (path: string, o: { method?: string; host?: string; body?: unknown; text?: string; port?: number; origin?: string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; body: Buffer; type: string; headers: Record<string, unknown> }>((ok, fail) => {
  const port = o.port ?? ui.port;
  const rq = request({ agent: false, host: "127.0.0.1", port, path, method: o.method ?? "GET",
    headers: { host: o.host ?? `127.0.0.1:${port}`, ...o.headers, ...(o.origin ? { origin: o.origin } : {}), ...(o.body || o.text !== undefined ? { "content-type": "application/json" } : {}) } }, (res) => {
    const ch: Buffer[] = [];
    res.on("data", (c) => ch.push(c));
    res.on("end", () => ok({ status: res.statusCode!, body: Buffer.concat(ch), type: String(res.headers["content-type"]), headers: res.headers }));
  });
  rq.on("error", fail);
  rq.end(o.text ?? (o.body ? JSON.stringify(o.body) : undefined));
});
const jget = async (path: string, o?: any) => { const r = await raw(path, o); return { status: r.status, j: JSON.parse(r.body.toString()) }; };

check("bound to 127.0.0.1", ui.url.startsWith("http://127.0.0.1:"));
const page = await raw("/");
const assetUrls = [...page.body.toString().matchAll(/\/assets\/app\.[0-9a-f]{12}\.(?:css|js)/g)].map((m) => m[0]);
const pageJs = await raw(assetUrls.find((u) => u.endsWith(".js"))!), pageCss = await raw(assetUrls.find((u) => u.endsWith(".css"))!);
check("page served: a shell naming its stylesheet and script, each served as its type and kept by the browser for good", page.status === 200 && page.headers["cache-control"] === "no-store" && assetUrls.length === 2
  && pageJs.status === 200 && pageJs.type.startsWith("text/javascript") && pageJs.body.toString().includes("EventSource") && pageCss.status === 200 && pageCss.type.startsWith("text/css")
  && [pageJs, pageCss].every((r) => r.headers["cache-control"] === "public, max-age=31536000, immutable"), { assetUrls, page: page.headers, js: pageJs.headers });
const gz = await raw(assetUrls[0], { headers: { "accept-encoding": "gzip, br" } });
check("  gzipped when the browser accepts it, and the same text unzipped", gz.headers["content-encoding"] === "gzip" && gunzipSync(gz.body).equals(assetUrls[0].endsWith(".js") ? pageJs.body : pageCss.body) && gz.body.length < pageJs.body.length / 2);
check("  not gzipped when the browser refuses it (gzip;q=0)", (await raw(assetUrls[0], { headers: { "accept-encoding": "gzip;q=0, br" } })).headers["content-encoding"] === undefined);
check("  an asset of no build is 404, an Object property name too", (await raw("/assets/app.000000000000.js")).status === 404 && (await raw("/assets/constructor")).status === 404);
{
  const sheet = async (body: unknown) => (await jget("/api/sheet", { method: "POST", body })).j;
  const grid = await sheet({}), cli = await cliAsync(["-p", dir, "sheet"]);
  check("UI and CLI return the same coverage grid", grid.url && grid.tiles?.[0].t === 0 && grid.uncovered?.length === 0
    && JSON.stringify(grid.tiles) === JSON.stringify(cli.tiles), grid);
  check("UI honors explicit times and rejects unknown sheet options", (await sheet({ times: [1] })).tiles?.length === 1 && !(await sheet({ cout: 1 })).ok);
}
const st0 = await raw("/api/state");
const st = await jget("/api/state");
check("state has timeline + revision + history", st.j.ok && st.j.revision === r0 + N && st.j.timeline.tracks.length > 0 && Array.isArray(st.j.history.undo), st.j);
const vid = st.j.timeline.tracks.find((t: any) => t.id === "main").clips[0];
const fr = await raw("/api/frame?t=0.5&scale=0.25");
check("frame is a JPEG", fr.status === 200 && fr.type === "image/jpeg" && fr.body[0] === 0xff && fr.body[1] === 0xd8);
const frameSequence = [0.1, 0.5, 1.2, 1.9, 0.3, 0.0, 1.0];
const frameIdentity: { t: number; status: number; same: boolean; bytes: number; expected: number }[] = [];
const freshFrames = new Map<number, Buffer>();
for (const t of frameSequence) {
  const cached = await raw(`/api/frame?t=${t}&scale=0.25`), fresh = await api.frameImage(dir, t, { scale: 0.25 });
  freshFrames.set(t, fresh.data);
  frameIdentity.push({ t, status: cached.status, same: cached.body.equals(fresh.data), bytes: cached.body.length, expected: fresh.data.length });
}
check("reused /api/frame bytes match fresh renderers across ascending, descending, and jump seeks", frameIdentity.every((x) => x.status === 200 && x.same), frameIdentity);
{ // a hand-edited invalid project.json: a reused frame reports the invalid timeline, even for a time past its end
  const file = join(dir, "project.json"), good = readFileSync(file, "utf8"), bad = JSON.parse(good);
  bad.tracks.find((t: any) => t.id === "main").clips[0].not_a_field = 1;
  writeFileSync(file, JSON.stringify(bad));
  const r = await raw("/api/frame?t=999&scale=0.25");
  writeFileSync(file, good);
  const e = r.type === "application/json" ? JSON.parse(r.body.toString()).error : undefined;
  check("/api/frame of an invalid timeline is 422 invalid_timeline, not a time error", r.status === 422 && e?.code === "invalid_timeline", { status: r.status, error: e });
}
{ // a request queued on a cached Renderer that then fails starts over from the project as it is now (here shrunk from 4 s to 1 s), and its answer is that timeline's
  const { renderCachedFrame } = await import("../src/frame-cache.ts");
  const tlOf = (revision: number, duration: number) => ({ revision, settings: { fps: 30, duration }, tracks: [], assets: {} }) as any;
  let current = tlOf(1, 4), made = 0;
  const p: any = { root: join(tmp, "retry-fake"), load: () => current, requireValid: () => {}, absolutized: (x: any) => x };
  const renderMod: any = async () => ({
    encodeStill: (b: Buffer) => b,
    Renderer: class { layers = []; n = ++made; close() {} async frame() { if (this.n === 1) { current = tlOf(2, 1); throw new Error("decoder died"); } return Buffer.from(`made by renderer ${this.n}`); } },
  });
  const ask = (t: number) => renderCachedFrame({ p, tl: current, scale: 0.25, light: false, t, guides: false, format: "jpeg", drawable: (_: any, x: any) => x, renderMod }, 0).catch((x) => x);
  const [a, b, c]: any[] = await Promise.all([ask(0.5), ask(0.5), ask(2)]);
  const shown = (x: any) => x instanceof Error ? { error: String(x), code: (x as any).code } : { ...x, data: String(x.data) };
  check("requests queued on a failing cached Renderer are answered from the reloaded project: its revision, and a time past its new end is refused",
    a instanceof Error && b.revision === 2 && b.t === 0.5 && String(b.data) === "made by renderer 2" && c?.code === "bad_value", { a: shown(a), b: shown(b), c: shown(c) });
}
{ // a cached frame Renderer is the files' it was made for: a source rewritten in place (its size, mtime and inode kept) gets a new one; nothing changed, the same one
  const { renderCachedFrame, closeFrameCache } = await import("../src/frame-cache.ts");
  const file = join(tmp, "frame-swap.bin"), sec = Math.floor(Date.now() / 1000) - 60;
  writeFileSync(file, "aaaa"); utimesSync(file, sec, sec);
  const tl: any = { revision: 1, settings: { fps: 30, duration: 2 }, tracks: [], assets: { a: { kind: "video", path: file } } };
  const p: any = { root: join(tmp, "frame-swap"), load: () => tl, requireValid: () => {}, absolutized: (x: any) => x };
  let made = 0;
  const renderMod: any = async () => ({ encodeStill: (b: Buffer) => b, Renderer: class { layers = []; n = ++made; close() {} async frame() { return Buffer.from(String(this.n)); } } });
  const ask = async () => String((await renderCachedFrame({ p, tl, scale: 0.25, light: false, t: 0.5, guides: false, format: "jpeg", drawable: (_: any, x: any) => x, renderMod })).data);
  const first = await ask(), same = await ask(), was = await rewriteInPlace(file, () => writeFileSync(file, "bbbb"), sec);
  const now = statSync(file), kept = now.size === was.size && now.mtimeMs === was.mtimeMs && now.ino === was.ino, swapped = await ask();
  await closeFrameCache(p.root);
  check("a cached frame Renderer: the same one while its files are unchanged, a new one once a source is rewritten in place with its size, mtime and inode kept",
    kept && first === "1" && same === "1" && swapped === "2", { kept, first, same, swapped });
}
{
  const layersDir = join(tmp, "layers"), madeLayers = api.create(layersDir, { preset: "square" });
  await api.apply(layersDir, Array.from({ length: 3 }, () => ({ op: "add_clip" as const, track: "main", src: join(media, "a.mp4"), duration: 2.5 })), { revision: madeLayers.revision });
  const scrubUi = await startUi(layersDir, { port: 0 });
  const last = await raw("/api/frame?t=6.5&scale=0.25", { port: scrubUi.port });
  const first = await raw("/api/frame?t=0.5&scale=0.25", { port: scrubUi.port });
  const layers = api.frameCacheVideoLayers(layersDir);
  const farOpen = layers.filter((L) => L.open && (0.5 < L.start - 1 || 0.5 > L.end + 1));
  check("a backward scrub closes cached video layers far from the playhead", last.status === 200 && first.status === 200 && layers.length === 3
    && layers.some((L) => L.open && L.start <= 0.5 && 0.5 < L.end) && farOpen.length === 0, layers);
  scrubUi.server.closeAllConnections?.();
  await new Promise((ok) => scrubUi.server.close(ok));
  await api.closeFrameCache(layersDir);
}
{ // an aborted frame request stops where it is: each check of renderCachedFrame's signal, seen through a stand-in renderer that counts what it is asked to do
  const { renderCachedFrame, closeFrameCache } = await import("../src/frame-cache.ts");
  const tl: any = { revision: 1, settings: { fps: 30, duration: 4 }, tracks: [], assets: {} };
  // a gate: pass() marks it reached and waits until open()
  const gate = () => { let open = () => {}, reached = () => {}; const opened = new Promise<void>((ok) => (open = ok)), at = new Promise<void>((ok) => (reached = ok)); return { open, at, pass: () => { reached(); return opened; } }; };
  const fake = (name: string, o: { mod?: ReturnType<typeof gate>; frame?: ReturnType<typeof gate>; drawn?: (n: number) => void } = {}) => {
    const n = { mods: 0, made: 0, frames: 0, encodes: 0, drawables: 0 };
    const p: any = { root: join(tmp, "abort-" + name), load: () => tl, requireValid: () => {}, absolutized: (x: any) => x };
    const renderMod: any = async () => {
      n.mods++;
      if (o.mod) await o.mod.pass();
      return { encodeStill: (b: Buffer) => { n.encodes++; return b; },
        Renderer: class { layers = []; constructor() { n.made++; } close() {} async frame() { n.frames++; if (o.frame && n.frames === 1) await o.frame.pass(); return Buffer.from("frame"); } } };
    };
    const drawable = (_: any, x: any) => { n.drawables++; o.drawn?.(n.drawables); return x; };
    const ask = (signal?: AbortSignal) => renderCachedFrame({ p, tl, scale: 0.25, light: false, t: 0.5, guides: false, format: "jpeg", signal, drawable, renderMod }).then((r) => r, (e) => e);
    return { n, ask, root: p.root };
  };
  const isAbort = (x: unknown) => (x as any)?.name === "AbortError";
  {
    const f = fake("entry"), r = await f.ask(AbortSignal.abort());
    check("an already aborted frame request loads no renderer module", isAbort(r) && f.n.mods === 0, { r: String(r), n: f.n });
  }
  {
    const mod = gate(), f = fake("mod", { mod }), ctl = new AbortController(), pending = f.ask(ctl.signal);
    await mod.at; ctl.abort(); mod.open();
    const r = await pending;
    check("a frame request aborted while the renderer module loads makes no Renderer", isAbort(r) && f.n.mods === 1 && f.n.made === 0, { r: String(r), n: f.n });
    await closeFrameCache(f.root);
  }
  {
    const frame = gate();
    let queued = () => {};
    const second = new Promise<void>((ok) => (queued = ok));
    const f = fake("queue", { frame, drawn: (n) => { if (n === 2) queued(); } }), ctl = new AbortController();
    const first = f.ask(), later = f.ask(ctl.signal);
    await frame.at; await second; // after drawable, renderCachedFrame fingerprints the timeline, selects the cache entry and queues work before yielding
    ctl.abort(); frame.open();
    const [a, b] = await Promise.all([first, later]);
    check("a frame request aborted while queued behind another is not drawn", !isAbort(a) && isAbort(b) && f.n.frames === 1, { a: String(a), b: String(b), n: f.n });
    await closeFrameCache(f.root);
  }
  {
    const frame = gate(), f = fake("draw", { frame }), ctl = new AbortController();
    const setT = globalThis.setTimeout;
    let idle = 0;
    const pending = f.ask(ctl.signal);
    await frame.at;
    (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => { if (ms === 30_000) idle++; return setT(fn, ms, ...a); };
    ctl.abort(); frame.open();
    const r = await pending;
    globalThis.setTimeout = setT;
    check("a frame request aborted while it is drawn encodes nothing", f.n.frames === 1 && f.n.encodes === 0, f.n);
    check("  and is answered as aborted, not with an empty frame", isAbort(r), String(r));
    check("  and its Renderer still gets the idle close", idle === 1, { idle });
    await closeFrameCache(f.root);
  }
}
{ // a /api/frame request whose client went away is aborted on the server: the requests a scrub cancelled are not drawn after the one being drawn
  const { Renderer } = await import("../src/render.ts");
  const abortDir = join(tmp, "abort-ui"), made0 = api.create(abortDir, { preset: "square" });
  await api.apply(abortDir, [{ op: "add_clip" as const, track: "main", src: join(media, "a.mp4"), duration: 2 }], { revision: made0.revision });
  const uncached = await api.frameImage(abortDir, 0.5, { scale: 0.25, signal: AbortSignal.abort() }).then((r) => r, (e) => e);
  check("an already aborted frame request without the Renderer cache renders nothing", (uncached as any)?.name === "AbortError", String(uncached));
  const abortUi = await startUi(abortDir, { port: 0 });
  const draw = Renderer.prototype.frame, AC = globalThis.AbortController;
  let drawn = 0, made = 0, aborts = 0, open = () => {}, reached = () => {};
  const held = new Promise<void>((ok) => (open = ok)), at = new Promise<void>((ok) => (reached = ok));
  Renderer.prototype.frame = async function (this: any, ...a: any[]) { if (++drawn === 1) { reached(); await held; } return (draw as any).apply(this, a); } as any;
  (globalThis as any).AbortController = class extends AC { constructor() { super(); made++; } abort(reason?: unknown) { aborts++; super.abort(reason); } };
  try {
    const first = raw("/api/frame?t=0.5&scale=0.25", { port: abortUi.port });
    await at;
    const gone = [0.6, 0.7, 0.8].map((t) => { const rq = request({ agent: false, host: "127.0.0.1", port: abortUi.port, path: "/api/frame?t=" + t + "&scale=0.25" }); rq.on("error", () => {}); rq.end(); return rq; });
    const arrived = await until(() => made === 4, 5000); // each request makes its AbortController as the handler starts
    gone.forEach((rq) => rq.destroy());
    const closed = await until(() => aborts === 3, 5000);
    open();
    const a = await first, last = await raw("/api/frame?t=0.9&scale=0.25", { port: abortUi.port }); // queued after the cancelled ones: they are settled when it answers
    check("requests a client cancelled during a frame are aborted on the server and not drawn after it",
      arrived && closed && a.status === 200 && last.status === 200 && drawn === 2, { arrived, closed, made, aborts, drawn, first: a.status, last: last.status });
  } finally {
    Renderer.prototype.frame = draw;
    globalThis.AbortController = AC;
    abortUi.server.closeAllConnections?.();
    await new Promise((ok) => abortUi.server.close(ok));
    await api.closeFrameCache(abortDir);
  }
}
{
  const captionsDir = join(tmp, "captions"), srtPath = join(tmp, "preview.srt");
  const madeCaptions = api.create(captionsDir, { preset: "square" });
  writeFileSync(srtPath, "1\n00:00:00,000 --> 00:00:02,000\nMANGO\n");
  await api.apply(captionsDir, [
    { op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2 },
    { op: "add_captions", srt: srtPath, preset: "clean" },
  ], { revision: madeCaptions.revision });
  const captionsUi = await startUi(captionsDir, { port: 0 });
  const first = await raw("/api/frame?t=0.5&scale=0.25", { port: captionsUi.port });
  const was = statSync(srtPath);
  writeFileSync(srtPath, "1\n00:00:00,000 --> 00:00:02,000\nBERRY\n");
  utimesSync(srtPath, was.atimeMs / 1000, (was.mtimeMs + 2000) / 1000);
  const changed = await raw("/api/frame?t=0.5&scale=0.25", { port: captionsUi.port });
  const fresh = await api.frameImage(captionsDir, 0.5, { scale: 0.25 });
  check("an in-place SRT edit invalidates the frame cache without changing the project revision",
    first.status === 200 && changed.status === 200 && first.headers["x-revision"] === changed.headers["x-revision"]
    && changed.body.equals(fresh.data) && !changed.body.equals(first.body),
    { first: first.headers["x-revision"], changed: changed.headers["x-revision"], fresh: changed.body.equals(fresh.data), differs: !changed.body.equals(first.body) });
  captionsUi.server.closeAllConnections?.();
  await new Promise((ok) => captionsUi.server.close(ok));
  await api.closeFrameCache(captionsDir);
}
{ // a drag's picture (light=1) is an interactive one (graded after the resize, media.ts): drawn by its own cached renderer, so the exact picture
  // asked between two light ones is still byte for byte the fresh exact frame
  const gradedDir = join(tmp, "graded"), madeGraded = api.create(gradedDir, { preset: "square" });
  await api.apply(gradedDir, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2, color: { look: "teal_orange" } }], { revision: madeGraded.revision });
  const gradedUi = await startUi(gradedDir, { port: 0 });
  try {
    const ask = (light: boolean) => raw(`/api/frame?t=0.5&scale=0.25${light ? "&light=1" : ""}`, { port: gradedUi.port });
    const light1 = await ask(true), exact = await ask(false), light2 = await ask(true), fresh = await api.frameImage(gradedDir, 0.5, { scale: 0.25 });
    check("a light frame of a graded clip is drawn apart from the exact one: the exact frame between two light ones is the fresh exact frame, and the light ones differ from it",
      [light1, exact, light2].every((x) => x.status === 200) && exact.body.equals(fresh.data) && light1.body.equals(light2.body) && !light1.body.equals(exact.body),
      { status: [light1.status, exact.status, light2.status], exactFresh: exact.body.equals(fresh.data), lightSame: light1.body.equals(light2.body) });
  } finally {
    gradedUi.server.closeAllConnections?.();
    await new Promise((ok) => gradedUi.server.close(ok));
    await api.closeFrameCache(gradedDir);
  }
}
{
  const alphaDir = join(tmp, "alpha-bg"), red = join(media, "red.png"), green = join(media, "green.png");
  ff("-f", "lavfi", "-i", "color=c=red:size=64x64", "-frames:v", "1", red);
  ff("-f", "lavfi", "-i", "color=c=green:size=64x64", "-frames:v", "1", green);
  const madeAlpha = api.create(alphaDir, { preset: "square" });
  await api.apply(alphaDir, [
    { op: "set_settings", background: "#00000080" },
    { op: "add_clip", track: "main", src: red, duration: 1 },
    { op: "add_clip", track: "main", src: green, duration: 1 },
  ], { revision: madeAlpha.revision });
  const first = await api.frameImage(alphaDir, 0.5, { reuse: true, scale: 0.25, format: "png" });
  const reused = await api.frameImage(alphaDir, 1.5, { reuse: true, scale: 0.25, format: "png" });
  const fresh = await api.frameImage(alphaDir, 1.5, { scale: 0.25, format: "png" });
  check("a reused Renderer clears before painting a translucent background",
    !first.data.equals(reused.data) && reused.data.equals(fresh.data),
    { changed: !first.data.equals(reused.data), fresh: reused.data.equals(fresh.data) });
  await api.closeFrameCache(alphaDir);
}
{
  const unstatDir = join(tmp, "unstat"), madeUnstat = api.create(unstatDir, { preset: "square" });
  await api.apply(unstatDir, [{
    op: "add_clip", track: "text", text: `${unstatDir}/project.json/x`, at: 0, duration: 1,
  }], { revision: madeUnstat.revision });
  const unstatUi = await startUi(unstatDir, { port: 0 });
  const cached = await raw("/api/frame?t=0.5&scale=0.25", { port: unstatUi.port });
  const fresh = await api.frameImage(unstatDir, 0.5, { scale: 0.25 });
  check("an unstatable absolute-looking text string does not break frame rendering",
    cached.status === 200 && cached.body.equals(fresh.data), { status: cached.status, same: cached.body.equals(fresh.data) });
  unstatUi.server.closeAllConnections?.();
  await new Promise((ok) => unstatUi.server.close(ok));
  await api.closeFrameCache(unstatDir);
}
const late = await raw(`/api/frame?t=${st.j.duration}&scale=0.25`);
check("a frame time at the duration is refused as bad_value", late.status >= 400 && late.status < 500 && late.type === "application/json" && JSON.parse(late.body.toString()).error.code === "bad_value", late.status);
check("every response carries nosniff and a framing restriction", [page, st0, fr].every((r) => r.headers["x-content-type-options"] === "nosniff" && r.headers["x-frame-options"] === "DENY" && String(r.headers["content-security-policy"]).includes("frame-ancestors 'none'")), [page, st0, fr].map((r) => r.headers));
const th = await raw(`/api/thumb/${vid.asset}?t=0.5`);
check("video thumbnail", th.status === 200 && th.body[0] === 0xff && th.body[1] === 0xd8);
const stillAsset = Object.entries(st.j.timeline.assets).find(([, a]: [string, any]) => a.kind === "image")?.[0];
const stillThumb = await raw(`/api/thumb/${stillAsset}?placeholder`);
const stillSize = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height,pix_fmt", "-of", "csv=p=0", "-i", "pipe:0"], { input: stillThumb.body, encoding: "utf8" }).stdout.trim();
// 4:2:0: a JPEG still decodes as 4:4:4, which the encoder would otherwise keep (about 1.75x the bytes)
check("still thumbnails are resized 4:2:0 JPEGs, not original images", stillThumb.status === 200 && stillThumb.type === "image/jpeg" && stillSize === "160,120,yuvj420p", stillSize);
const stillLate = await raw(`/api/thumb/${stillAsset}?t=2`); // a video clip of a still with in: 2 asks for its in-point; a still has one picture, at 0
check("  a still's thumbnail at a later time is its picture, not a failed seek", stillLate.status === 200 && stillLate.type === "image/jpeg" && stillLate.body.equals(stillThumb.body), [stillLate.status, stillLate.type]);
{ // the thumbnail is made at the exact time asked: two times in one hundredth are two frames at 30 fps, and the second is not the cached first
  const [f10, f11] = [await raw(`/api/thumb/${vid.asset}?t=0.3301`), await raw(`/api/thumb/${vid.asset}?t=0.3349`)];
  check("thumbnails at times less than a hundredth apart are cached apart", f10.status === 200 && f11.status === 200 && !f10.body.equals(f11.body), [f10.status, f11.status, f10.body.length, f11.body.length]);
}
await api.closeFrameCache(dir); // its cached decoders hold the media open, and Windows cannot rename an open file; the blocks below replace it
{
  const srcAbs = resolve(dir, st.j.timeline.assets[vid.asset].path), keep = srcAbs + ".keep";
  await settled(() => renameSync(srcAbs, keep));
  let thumb: Awaited<ReturnType<typeof raw>>;
  try {
    ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=64x64:r=10:d=1", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=1", "-map", "0:v", "-map", "1:v", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-disposition:v:0", "0", "-disposition:v:1", "default", srcAbs);
    thumb = await raw(`/api/thumb/${vid.asset}?t=0.5`);
  } finally { await settled(() => rmSync(srcAbs, { force: true })); await settled(() => renameSync(keep, srcAbs)); }
  const rgb = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: thumb.body }).stdout;
  check("a thumbnail reads the first video stream, not the default stream", thumb.status === 200 && rgb.length === 3 && rgb[0] < 30 && rgb[1] > 200 && rgb[2] < 30, [...rgb]);
}
{ // a thumbnail ffmpeg cannot make is an error response that is not cached, never an empty 200
  const srcAbs = resolve(dir, st.j.timeline.assets[vid.asset].path), away = srcAbs + ".away";
  renameSync(srcAbs, away);
  const bt = await raw(`/api/thumb/${vid.asset}?t=2.5`);
  const placeholder = await raw(`/api/thumb/${vid.asset}?t=2.5&placeholder`);
  renameSync(away, srcAbs);
  check("failed thumbnail -> error status, no long cache", bt.status >= 400 && !String(bt.headers["cache-control"]).includes("max-age"), [bt.status, bt.headers["cache-control"], bt.body.length]);
  check("failed thumbnail requested by the editor shows an uncached placeholder", placeholder.status === 200 && placeholder.type === "image/svg+xml" && placeholder.headers["cache-control"] === "no-store");
}
{ // the file behind an asset changes (replaced in place): the next thumbnail is the new picture, and none is cached by the browser
  const srcAbs = resolve(dir, st.j.timeline.assets[vid.asset].path), keep = srcAbs + ".keep";
  const first = await raw(`/api/thumb/${vid.asset}?t=0.5`);
  await settled(() => renameSync(srcAbs, keep));
  ff("-f", "lavfi", "-i", "color=c=red:size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", srcAbs);
  const second = await raw(`/api/thumb/${vid.asset}?t=0.5`);
  await settled(() => rmSync(srcAbs)); await settled(() => renameSync(keep, srcAbs));
  check("a thumbnail follows the file: replaced in place -> a new picture, header no-cache", second.status === 200 && !second.body.equals(first.body) && second.headers["cache-control"] === "no-cache" && first.headers["cache-control"] === "no-cache", [first.status, second.status, first.headers["cache-control"], second.headers["cache-control"]]);
}
{ // a replacement whose mtime was set back to the old value is still a new picture: the key also holds the size
  const srcAbs = resolve(dir, st.j.timeline.assets[vid.asset].path), keep = srcAbs + ".keep";
  const sec = Math.floor(Date.now() / 1000) - 60; // a whole second: every file system stores it exactly, so the replacement gets the very same mtime back
  utimesSync(srcAbs, sec, sec);
  const was = statSync(srcAbs), first = await raw(`/api/thumb/${vid.asset}?t=0.5`);
  await settled(() => renameSync(srcAbs, keep));
  ff("-f", "lavfi", "-i", "color=c=blue:size=320x180:rate=30:duration=1", "-pix_fmt", "yuv420p", srcAbs);
  utimesSync(srcAbs, sec, sec);
  const sameMtime = statSync(srcAbs).mtimeMs === was.mtimeMs && statSync(srcAbs).size !== was.size;
  const second = await raw(`/api/thumb/${vid.asset}?t=0.5`);
  await settled(() => rmSync(srcAbs)); await settled(() => renameSync(keep, srcAbs));
  check("a thumbnail follows the file: a replacement of another size with the old mtime -> a new picture", sameMtime && second.status === 200 && !second.body.equals(first.body), [sameMtime, first.status, second.status]);
}
{ // a thumbnail is the picture at its time where an input seek there does not land: near the picture's start of an flv (h264, sound) or an avi (mpeg4, B-frames), and in an mpegts with a keyframe each second (its seek can land after the target)
  const T = join(tmp, "thumbs"), shots: [string, number][] = [["ns.flv", 0], ["ns.avi", 0], ["key.ts", 0.5], ["key.ts", 2.5]];
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=2", "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-c:a", "aac", join(media, "ns.flv"));
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=2", "-c:v", "mpeg4", "-bf", "2", join(media, "ns.avi"));
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=4", "-c:v", "libx264", "-x264-params", "keyint=25:min-keyint=25:scenecut=0", "-f", "mpegts", join(media, "key.ts"));
  const tm = api.create(T, { preset: "square" });
  await api.apply(T, ["ns.flv", "ns.avi", "key.ts"].map((f) => ({ op: "add_clip", track: "main", src: join(media, f), duration: 1 })), { revision: tm.revision });
  const assets = Object.entries(JSON.parse(readFileSync(join(T, "project.json"), "utf8")).assets as Record<string, { path: string; container_start: number }>);
  const tu = await startUi(T, { port: 0 }), got: unknown[] = [];
  for (const [f, t] of shots) {
    const [id, a] = assets.find(([, a]) => basename(a.path) === f)!, r = await raw(`/api/thumb/${id}?t=${t}`, { port: tu.port });
    // the picture at t on the container's clock, decoded from the file's start
    const want = spawnSync("ffmpeg", ["-v", "error", "-copyts", "-i", join(media, f), "-map", "0:V:0", "-ss", String(t + a.container_start), "-frames:v", "1", "-vf", "scale=160:160:force_original_aspect_ratio=decrease,format=yuvj420p", "-f", "image2pipe", "-c:v", "mjpeg", "-"]).stdout;
    got.push([f, t, r.status, r.body.length, want.length, r.body.equals(want)]);
  }
  tu.server.close();
  check("a thumbnail near the picture's start of an flv or avi, and one in an mpegts, is the picture at its time", got.every((g: any) => g[2] === 200 && g[5]), got);
}
const md = await raw(`/media/${vid.asset}`);
check("project asset served", md.status === 200 && md.type === "video/mp4" && md.body.length > 1000);
{
  const relinkProject = join(tmp, "relink-project");
  const created = api.create(relinkProject, { preset: "square" });
  await api.apply(relinkProject, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2 }],
    { revision: created.revision });
  const relinkUi = await startUi(relinkProject, { port: 0 });
  const state = await jget("/api/state", { port: relinkUi.port });
  const id = state.j.timeline.tracks.find((t: any) => t.id === "main").clips[0].asset;
  const first = await raw(`/media/${id}`, { port: relinkUi.port });
  const relinked = join(relinkProject, "media", "relinked.mp4");
  copyFileSync(join(media, "b.mp4"), relinked);
  const changed = await jget("/api/ops", { method: "POST", port: relinkUi.port, body: {
    ops: [{ op: "relink_asset", id, path: relinked }], revision: state.j.revision,
  } });
  const second = await raw(`/media/${id}`, { port: relinkUi.port });
  check("media lookup follows relink_asset after a cached lookup", first.status === 200 && changed.status === 200
    && second.status === 200 && second.body.equals(readFileSync(relinked)) && !second.body.equals(first.body),
  { first: first.status, changed: changed.status, second: second.status, bytes: [first.body.length, second.body.length] });
  relinkUi.server.closeAllConnections?.();
  await new Promise((ok) => relinkUi.server.close(ok));
}

// SSE: read the event stream and wait for a given revision
const events: any[] = [];
const ctl = new AbortController();
const sse = await fetch(base + "/api/events", { signal: ctl.signal });
(async () => {
  const rd = sse.body!.getReader(); let buf = "";
  try {
    for (;;) {
      const { value, done } = await rd.read(); if (done) break;
      buf += new TextDecoder().decode(value);
      let i; while ((i = buf.indexOf("\n\n")) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(blk)?.[1], data = /^data: (.*)$/m.exec(blk)?.[1];
        if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
      }
    }
  } catch { /* aborted */ }
})();
// SSE events arrive after the HTTP answer that caused them: wait for one, bounded to 5 s
const waitEvent = async (match: (e: any) => boolean) => {
  for (let i = 0; i < 100; i++) { if (events.some(match)) return true; await sleep(50); }
  return false;
};
const waitRev = (rev: number) => waitEvent((e) => e.event === "state" && e.data.revision === rev);
const waitJob = (id: string) => waitEvent((e) => e.event === "job" && e.data.id === id && e.data.status === "done");
check("SSE sends the current state on connect", await waitRev(r0 + N));

const ap = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "update_clip", id: vid.id, set: { opacity: 0.5 } }], revision: r0 + N, author: "mallory" } });
check("op via HTTP applied", ap.status === 200 && ap.j.ok && ap.j.revision === r0 + N + 1, ap.j);
{ const h = (await jget("/api/state")).j.history, top = h.undo.at(-1);
  check("the page's edit is recorded as 'you' whatever the request body says", top?.label === "update_clip" && top.author === "you", top);
  check("the page state's history is {undo, redo} lists of {label, author} entries", ["undo", "redo"].every((k) => Array.isArray(h[k]) && h[k].every((e: any) => typeof e.label === "string" && typeof e.author === "string")), h); }
check("SSE pushed the HTTP edit", await waitRev(r0 + N + 1));
{
  const w = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "update_clip", id: vid.id, set: { opacity: 0.6 } }], revision: r0 + N + 1, why: "dim it for the title" } });
  const top = (await jget("/api/state")).j.history.undo.at(-1);
  check("/api/ops takes a why that the page state's history lists", w.status === 200 && top?.why === "dim it for the title", [w.j, top]);
  const bw = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "update_clip", id: vid.id, set: { opacity: 0.7 } }], revision: r0 + N + 2, why: "" } });
  check("  a blank why is bad_value (422, like every refused value)", bw.status === 422 && bw.j.error.code === "bad_value", bw.j);
  const wu = await jget("/api/undo", { method: "POST", body: { revision: r0 + N + 2 } });
  check("  and /api/undo reports it", wu.j.undone?.[0]?.why === "dim it for the title", wu.j);
}
const cf = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "update_clip", id: vid.id, set: { opacity: 0.2 } }], revision: r0 } });
check("stale page edit -> 409 conflict with hint", cf.status === 409 && cf.j.error.code === "conflict" && /reload/.test(cf.j.error.hint), cf.j);
check("  and the page's notice is the shared text: it names who changed the project, the page's own edit as \"you\"", cf.j.error.message.includes('"you" update_clip') && cf.j.error.changes?.some((c: any) => c.author === "you" && c.label === "update_clip"), cf.j.error);
for (const path of ["/api/ops", "/api/redo"]) { // an op that does not exist, so a server that wrongly accepted the call would still change nothing
  const miss = await jget(path, { method: "POST", body: { ops: [{ op: "no_such_op" }] } });
  check(`${path} with no revision -> 400 missing_revision`, miss.status === 400 && miss.j.error.code === "missing_revision" && !!miss.j.error.hint, miss.j);
}
const bad = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "update_clip", id: vid.id, set: { opacity: "lots" } }], revision: (await api.info(dir)).revision } });
check("invalid batch rejected with issues", bad.status === 422 && bad.j.error.code === "validation_failed" && bad.j.error.issues?.length, bad.j);
{
  const text = st.j.timeline.tracks.find((t: any) => t.id === "text").clips[0];
  const before = freshFrames.get(0.5)!;
  await applyLatest(dir, [{ op: "update_clip", id: text.id, set: { text: "Frame cache edit" } }]);
  const changed = await raw("/api/frame?t=0.5&scale=0.25"), fresh = await api.frameImage(dir, 0.5, { scale: 0.25 });
  const revision = (await api.info(dir)).revision;
  check("a picture edit invalidates the cached frame and returns the new revision", changed.status === 200 && Number(changed.headers["x-revision"]) === revision
    && fresh.revision === revision && changed.body.equals(fresh.data) && !changed.body.equals(before), { header: changed.headers["x-revision"], revision, same: changed.body.equals(fresh.data), changed: !changed.body.equals(before) });

  const projectFile = join(dir, "project.json"), timeline = JSON.parse(readFileSync(projectFile, "utf8"));
  const unchangedRevision = timeline.revision;
  timeline.tracks.find((t: any) => t.id === "text").clips.find((c: any) => c.id === text.id).text = "Hand-edited frame";
  writeFileSync(projectFile, JSON.stringify(timeline));
  const hand = await raw("/api/frame?t=0.5&scale=0.25"), handFresh = await api.frameImage(dir, 0.5, { scale: 0.25 });
  check("a hand edit without a revision bump invalidates the cached frame", hand.status === 200 && Number(hand.headers["x-revision"]) === unchangedRevision
    && handFresh.revision === unchangedRevision && hand.body.equals(handFresh.data) && !hand.body.equals(changed.body), { header: hand.headers["x-revision"], revision: unchangedRevision, same: hand.body.equals(handFresh.data), changed: !hand.body.equals(changed.body) });
}

for (const [what, text, code] of [["{}", "{}", "bad_request"], ["[]", "[]", "bad_json"], ["an ops value that is not a list", '{"ops":"add_marker"}', "bad_request"]] as const) {
  const r = await jget("/api/ops", { method: "POST", text });
  check(`/api/ops with ${what}: 400 ${code}`, r.status === 400 && r.j.ok === false && r.j.error.code === code, r);
}
const histBefore = (await jget("/api/state")).j;
const arrUndo = await jget("/api/undo", { method: "POST", text: "[]" });
const histAfter = (await jget("/api/state")).j;
check("/api/undo with []: 400 bad_json, and the history is unchanged", arrUndo.status === 400 && arrUndo.j.error.code === "bad_json" && histAfter.revision === histBefore.revision && JSON.stringify(histAfter.timeline) === JSON.stringify(histBefore.timeline), { arrUndo, before: histBefore.revision, after: histAfter.revision });
for (const [path, body] of [["/api/ops", { ops: [{ op: "add_marker", t: 1 }], revision: "abc" }], ["/api/undo", { revision: "abc" }], ["/api/ops", { ops: [{ op: "add_marker", t: 1 }], revision: String(r0) }]] as const) {
  const r = await jget(path, { method: "POST", body });
  check(`${path} with revision ${JSON.stringify(body.revision)}: bad_revision that echoes the value as sent`, r.status === 400 && r.j.error.code === "bad_revision" && r.j.error.message.includes(`got ${JSON.stringify(body.revision)}`), r);
}

const ext = await cliAsync(["-p", dir, "op", "add_marker", "t=2.5", "label=agent", "--revision", (await api.info(dir)).revision]);
check("SSE pushed an edit made by another process", ext.ok && await waitRev(ext.revision), ext);
const pushed = events.findLast((e) => e.event === "state").data;
check("pushed state contains the agent's marker", pushed.timeline.markers.some((m: any) => m.label === "agent"));
check("the pushed history names the other process's declared author", pushed.history.undo.at(-1)?.author === "ui-test", pushed.history.undo.at(-1));

const un = await jget("/api/undo", { method: "POST", body: { revision: ext.revision, author: "mallory" } });
check("undo via HTTP", un.status === 200 && un.j.undone?.length === 1 && un.j.revision === ext.revision + 1, un.j);
check("the page's undo reports the agent's author and 'you' as who undid it", un.j.undone[0].author === "ui-test" && un.j.undone[0].movedBy === "you", un.j.undone);

{ // the activity list reads the history itself: each entry's revision, author and change, and the state it holds drawn by the same renderer
  const a1 = await applyLatest(dir, [{ op: "add_clip", track: "text", text: "Activity", at: 0.2, duration: 1, id: "act1" }], { author: "agent-x" });
  const a2 = await applyLatest(dir, [{ op: "update_clip", id: "act1", set: { text: "Activity 2", opacity: 0.5 } }]);
  const a3 = await applyLatest(dir, [{ op: "remove_clip", id: "act1" }], { author: "agent-x" });
  const h = (await jget("/api/state")).j.history, top = h.undo.slice(-3);
  check("history entries carry the revision of the state they hold and when they were stored, and how many each stack holds",
    top.map((e: any) => e.revision).join() === [a1.revision - 1, a2.revision - 1, a3.revision - 1].join() && top.every((e: any) => typeof e.time === "number")
    && h.total.undo >= h.undo.length && h.total.redo === h.redo.length, { top, total: h.total });
  const ch = async (rev: number, stack = "undo") => jget("/api/change?stack=" + stack + "&revision=" + rev);
  const add = (await ch(a1.revision - 1)).j, upd = (await ch(a2.revision - 1)).j, rem = (await ch(a3.revision - 1)).j;
  check("/api/change: an added clip, by its author, between the two revisions, placed on the timeline",
    add.ok && add.entry.author === "agent-x" && add.before.revision === a1.revision - 1 && add.after.revision === a1.revision
    && add.changes.some((c: any) => c.kind === "added" && c.what === "clip" && c.id === "act1" && c.track === "text" && c.t === 0.2 && c.end === 1.2), add);
  const f = upd.changes?.find((c: any) => c.id === "act1")?.fields ?? [];
  check("  a changed clip lists each field before and after, and nothing else", upd.entry.author === "test" && upd.changes.length === 1
    && f.map((x: any) => x.key).join() === "opacity,text" && f[1].before === '"Activity"' && f[1].after === '"Activity 2"' && f[0].before === undefined && f[0].after === "0.5", upd);
  check("  a removed clip keeps where it was, so it can be found", rem.changes.some((c: any) => c.kind === "removed" && c.id === "act1" && c.t === 0.2 && c.type === "text") && rem.after.revision === a3.revision, rem);
  const old = await raw("/api/frame?t=0.5&scale=0.25&revision=" + (a3.revision - 1)), oldApi = await api.frameImage(dir, 0.5, { scale: 0.25, revision: a3.revision - 1 }), now = await raw("/api/frame?t=0.5&scale=0.25");
  check("/api/frame?revision draws a kept state (the clip before it was removed), not project.json", old.status === 200 && Number(old.headers["x-revision"]) === a3.revision - 1
    && old.body.equals(oldApi.data) && !old.body.equals(now.body), { status: old.status, rev: old.headers["x-revision"] });
  const gone = await ch(a3.revision), bad = await ch(1, "sideways"), badFrame = await jget("/api/frame?t=0.5&revision=-1");
  check("/api/change on a revision no stack holds is 404 not_found naming the cure; a bad stack or revision is 400", gone.status === 404 && gone.j.error.code === "not_found" && /reload the history/.test(gone.j.error.hint)
    && bad.status === 400 && bad.j.error.code === "bad_request" && badFrame.status === 400, [gone.j, bad.j, badFrame.j]);
  const un3 = await jget("/api/undo", { method: "POST", body: { revision: a3.revision } }), redoCh = (await ch(a3.revision, "redo")).j; // the redo entry holds what project.json was before the undo
  check("  an undone entry is read from the redo stack in redo's direction: what redo would do again", un3.status === 200
    && redoCh.changes?.some((c: any) => c.kind === "removed" && c.id === "act1") && redoCh.before.revision === un3.j.revision && redoCh.after.revision === a3.revision, redoCh);
  await jget("/api/redo", { method: "POST", body: { revision: un3.j.revision } });
}

// ---------------------------------------------------------------- guards
console.log("guards");
for (const p of ["/files/../project.json", "/files/renders/../../project.json", "/files/%2e%2e/project.json", "/media/..%2f..%2fetc%2fpasswd"]) {
  const r = await raw(p);
  check(`traversal rejected: ${p}`, r.status === 403 || r.status === 404, r.status);
  check(`  no project.json leaked`, !r.body.toString().includes('"tracks"'));
}
check("project.json outside renders/previews refused", (await raw("/files/project.json")).status === 403);
check("unknown asset id -> 404", (await raw("/media/nope")).status === 404);
check("foreign Host header refused (DNS rebinding)", (await raw("/api/state", { host: "evil.example:80" })).status === 403);
for (const [method, p] of [["GET", "/%"], ["GET", "/api/state%"], ["GET", "/media/%E0%A4%A"], ["GET", "/files/renders/%zz"], ["GET", "/api/jobs/%"], ["GET", "//"], ["POST", "/api/render%"]]) {
  const r = await raw(p, { method, body: method === "POST" ? {} : undefined });
  check(`a request target that does not parse: ${method} ${p} -> 400 bad_request`, r.status === 400 && JSON.parse(r.body.toString()).error?.code === "bad_request", [r.status, r.body.toString().slice(0, 120)]);
}
check("  the server keeps serving", (await raw("/api/state")).status === 200);
const xo = await new Promise<number>((ok) => {
  const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/ops", method: "POST",
    headers: { host: `127.0.0.1:${ui.port}`, origin: "http://evil.example", "content-type": "application/json" } }, (res) => { res.resume(); ok(res.statusCode!); });
  rq.end(JSON.stringify({ ops: [], revision: 0 }));
});
check("cross-origin POST refused", xo === 403);
const planned = await jget("/api/import/plan", { method: "POST", body: { paths: [join(media, "p.jpg")] } });
const extra = [await jget("/api/import/plan", { method: "POST", body: { paths: [media], folder: media } }), await jget("/api/import", { method: "POST", body: { paths: [media], folder: media, revision: 0 } })];
check("an import request with an argument it does not take is bad_arg, for the plan and the import", planned.status === 200 && planned.j.items.length === 1
  && extra.every((r) => r.status === 422 && r.j.error.code === "bad_arg" && /'folder'/.test(r.j.error.message)), [planned.j, extra.map((r) => [r.status, r.j.error])]);
// a 3-byte character split across two request writes; the rejected op echoes its name back, so no revision moves
const splitRev = (await api.info(dir)).revision;
const split = await new Promise<string>((ok) => {
  const body = Buffer.from(JSON.stringify({ ops: [{ op: "nope_ệ" }], revision: splitRev })), cut = body.indexOf(Buffer.from("ệ")) + 1;
  const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/ops", method: "POST", headers: { host: `127.0.0.1:${ui.port}`, "content-type": "application/json" } }, (res) => {
    const ch: Buffer[] = []; res.on("data", (c) => ch.push(c)); res.on("end", () => ok(Buffer.concat(ch).toString("utf8")));
  });
  rq.write(body.subarray(0, cut));
  setTimeout(() => rq.end(body.subarray(cut)), 300);
});
check("POST body keeps multi-byte text whole across chunks", split.includes("nope_ệ") && !split.includes("\uFFFD"), split.slice(0, 300));

// a file dropped on the page: its bytes go to media/ under its own name, never over another file, and only as octet-stream
const upload = (name: string, body: Buffer, o: { type?: string; origin?: string; chunked?: boolean } = {}) => new Promise<{ status: number; j: any }>((ok, fail) => {
  const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/upload?name=" + encodeURIComponent(name), method: "POST",
    headers: { host: `127.0.0.1:${ui.port}`, "content-type": o.type ?? "application/octet-stream", ...(o.origin ? { origin: o.origin } : {}) } }, (res) => {
    const ch: Buffer[] = []; res.on("data", (c) => ch.push(c)); res.on("end", () => ok({ status: res.statusCode!, j: JSON.parse(Buffer.concat(ch).toString()) }));
  });
  rq.on("error", fail);
  if (o.chunked) { rq.write(body.subarray(0, body.length >> 1)); rq.end(body.subarray(body.length >> 1)); } else rq.end(body); // two writes: no content-length, the body is chunked
});
const jpg = readFileSync(join(media, "p.jpg"));
const up1 = await upload("drop.jpg", jpg), up2 = await upload("drop.jpg", jpg);
check("an upload lands in media/ under its name, a second one with the same name beside it (never over it)", up1.j.ok && up1.j.path === join(dir, "media", "drop.jpg") && up2.j.path === join(dir, "media", "drop-1.jpg")
  && readFileSync(up1.j.path).equals(jpg) && readFileSync(up2.j.path).equals(jpg), [up1, up2]);
const scratchLeft = () => (existsSync(join(dir, ".agentcut", "tmp")) ? readdirSync(join(dir, ".agentcut", "tmp")).filter((f) => f.startsWith("upload-")) : []);
const badUps = await Promise.all([upload("../x.jpg", jpg), upload(".hidden.jpg", jpg), upload("notes.txt", Buffer.from("x")), upload("drop.jpg", jpg, { type: "application/json" }), upload("x.jpg", jpg, { origin: "http://evil.example" })]);
check("an upload whose name is a path or hidden is bad_value, a non-media file bad_type, JSON 415, another origin 403; nothing is written",
  JSON.stringify(badUps.map((r) => [r.status, r.j.error?.code])) === '[[422,"bad_value"],[422,"bad_value"],[422,"bad_type"],[415,"bad_request"],[403,"forbidden"]]'
  && ["x.jpg", ".hidden.jpg", "notes.txt", "drop-2.jpg"].every((f) => !existsSync(join(dir, "media", f))) && !existsSync(join(tmp, "x.jpg")) && scratchLeft().length === 0, badUps.map((r) => [r.status, r.j.error]));
// the upload limit (MB, read per request): a body past it is refused whether it says its length up front or streams without one; nothing lands in media/
process.env.AGENTCUT_UPLOAD_MAX_MB = String(1000 / 2 ** 20); // 1000 bytes
const capUps = [await upload("small.jpg", Buffer.alloc(1000)), await upload("big.jpg", Buffer.alloc(1001)), await upload("stream.jpg", Buffer.alloc(4000), { chunked: true })];
const capBad: { status: number; j: any }[] = [];
for (const v of ["lots", " ", "Infinity"]) { process.env.AGENTCUT_UPLOAD_MAX_MB = v; capBad.push(await upload("odd.jpg", Buffer.alloc(10))); } // " " is no number and Infinity no limit: only 0 means none
delete process.env.AGENTCUT_UPLOAD_MAX_MB;
check("an upload up to AGENTCUT_UPLOAD_MAX_MB lands; past it (with a length, or chunked) it is 413 too_large and nothing is written; a limit that is not a finite number (only spaces, Infinity) is bad_value",
  JSON.stringify(capUps.map((r) => [r.status, r.j.error?.code ?? "ok"]).concat(capBad.map((r) => [r.status, r.j.error?.code]))) === '[[200,"ok"],[413,"too_large"],[413,"too_large"],[422,"bad_value"],[422,"bad_value"],[422,"bad_value"]]'
  && ["big.jpg", "stream.jpg", "odd.jpg"].every((f) => !existsSync(join(dir, "media", f))) && scratchLeft().length === 0, capUps.concat(capBad).map((r) => [r.status, r.j.error]));
check("  and its hint routes the file to an import by path, which does not copy it (no copy=true)", /import_media path=/.test(capUps[1].j.error?.hint) && !capUps[1].j.error.hint.includes("copy=true"), capUps[1].j.error);
const opsOctet = await new Promise<number>((ok) => {
  const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/ops", method: "POST", headers: { host: `127.0.0.1:${ui.port}`, "content-type": "application/octet-stream" } }, (res) => { res.resume(); ok(res.statusCode!); });
  rq.end("{}");
});
check("  and /api/ops still takes JSON only", opsOctet === 415, opsOctet);
{ // an upload the page cancels mid-body (the Media queue's Cancel aborts the request): nothing lands in media/ and its scratch is removed
  let sentPart = false;
  await new Promise<void>((ok) => {
    const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/upload?name=halfway.jpg", method: "POST", headers: { host: `127.0.0.1:${ui.port}`, "content-type": "application/octet-stream", "content-length": "100000" } });
    rq.on("error", () => ok());
    rq.write(Buffer.alloc(40_000), () => { sentPart = true; setTimeout(() => { rq.destroy(); ok(); }, 200); });
  });
  check("an upload aborted mid-body leaves no file in media/ and no scratch", sentPart && await until(() => scratchLeft().length === 0, 5000) && !existsSync(join(dir, "media", "halfway.jpg")), { sentPart, scratch: scratchLeft(), media: readdirSync(join(dir, "media")) });
}
for (const f of ["drop.jpg", "drop-1.jpg"]) rmSync(join(dir, "media", f));
// a clip's waveform: 50 peaks per second of the asset's sound; a file with no sound is an error, not an empty wave
ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", join(media, "tone.wav"));
const toneId = (await applyLatest(dir, [{ op: "import_media", path: join(media, "tone.wav") }])).results[0].asset;
const pk = await jget("/api/peaks/" + toneId), mute = await jget("/api/peaks/" + vid.asset);
check("/api/peaks: 50 peaks per second of the sound, a steady tone steady inside, 0..255", pk.j.ok && pk.j.rate === 50 && Math.abs(pk.j.peaks.length - 100) <= 1
  && pk.j.peaks.slice(2, -2).every((v: number) => v === pk.j.peaks[50] && v > 20 && v <= 255), { rate: pk.j.rate, n: pk.j.peaks?.length, some: pk.j.peaks?.slice(0, 5) });
check("  and a video with no sound answers decode_failed", mute.status === 422 && mute.j.error?.code === "decode_failed", mute);
{ // the routes that decode or draw share a small pool: a burst of waveforms starts two decodes at a time, and a request whose page went away stops its decode
  const bin = join(tmp, "peaks-bin"), starts = join(tmp, "peaks.starts"), release = join(tmp, "peaks.release");
  fakeBin(bin, "ffmpeg", `${ARGS}if (args.includes("f32le")) { fs.appendFileSync(${JSON.stringify(starts)}, process.pid + "\\n"); while (!fs.existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 25)); }
${passThrough(realBin("ffmpeg"))}`);
  const ids: string[] = [];
  for (const f of [440, 550, 660, 770]) { ff("-f", "lavfi", "-i", `sine=frequency=${f}:duration=1`, join(media, `burst-${f}.wav`)); ids.push((await applyLatest(dir, [{ op: "import_media", path: join(media, `burst-${f}.wav`) }])).results[0].asset); }
  const pids = () => (existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").filter(Boolean).map(Number) : []);
  const was = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${was}`;
  try {
    const burst = ids.slice(0, 3).map((id) => jget("/api/peaks/" + id));
    await until(() => pids().length >= 2, 20_000);
    await sleep(400);
    const held = pids().length;
    writeFileSync(release, "");
    const got = await Promise.all(burst);
    check("/api/peaks: three waveforms asked at once decode two at a time; all three answer", held === 2 && pids().length === 3 && got.every((g) => g.status === 200 && g.j.peaks.length > 40), { held, got: got.map((g) => g.status) });
    rmSync(release);
    const ctl = new AbortController(), left = fetch(ui.url + "api/peaks/" + ids[3], { signal: ctl.signal }).catch(() => "aborted");
    await until(() => pids().length === 4, 20_000);
    const pid = pids()[3];
    ctl.abort();
    check("  a waveform request whose page went away stops its decode", await left === "aborted" && await until(() => !isAlive(pid), 10_000), pid);
  } finally { process.env.PATH = was; writeFileSync(release, ""); }
}
// the library: each item a still from a scratch timeline, kept in previews/ui/library per AgentCut version; the scratch project is gone after
{
  const { VERSION } = await import("../src/version.ts");
  const bw = await raw("/api/library/look/bw"), file = join(dir, "previews", "ui", "library", `look-bw-${VERSION}.jpg`);
  const px = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: bw.body }).stdout;
  check("/api/library/look/bw: a JPEG of the test picture in that look (grey), saved in previews/ui/library", bw.status === 200 && bw.type === "image/jpeg" && existsSync(file)
    && px.length === 3 && Math.max(...px) - Math.min(...px) <= 6, { status: bw.status, px: [...px] });
  const xs = await raw("/api/library/look/warm", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } }), nav = await raw("/", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } });
  check("a request another site's page makes is refused (403, nothing rendered); opening the page from a link is not", xs.status === 403 && !existsSync(join(dir, "previews", "ui", "library", `look-warm-${VERSION}.jpg`)) && nav.status === 200, [xs.status, nav.status]);
  // another port of 127.0.0.1 (or a name under localhost) is the same site but another origin: only the page itself, a person typing the address (none) and a
  // client that sends no Sec-Fetch-Site (the CLI, curl) are served; opening the page from such a site's link still is
  const sheets = () => (existsSync(join(dir, "previews", "ui")) ? readdirSync(join(dir, "previews", "ui")).filter((f) => f.startsWith("sheet-")).length : 0), sheets0 = sheets();
  const site = (v: string | undefined, path = "/api/state", o: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => raw(path, { ...o, headers: { ...(v ? { "sec-fetch-site": v } : {}), ...o.headers } }).then((r) => r.status);
  const sites = { state: await site("same-site"), sheet: await site("same-site", "/api/sheet", { method: "POST", body: { count: 1 } }), own: await site("same-origin"), typed: await site("none"), cli: await site(undefined),
    link: await site("same-site", "/", { headers: { "sec-fetch-mode": "navigate" } }) };
  check("a request from another origin of the same site (another local port) is refused (403, no sheet drawn); the page's own, a typed address, a client without the header and a link to the page are served",
    sites.state === 403 && sites.sheet === 403 && sheets() === sheets0 && sites.own === 200 && sites.typed === 200 && sites.cli === 200 && sites.link === 200, sites);
  const m0 = statSync(file).mtimeMs, again = await raw("/api/library/look/bw");
  check("  a second request is the saved file", again.status === 200 && statSync(file).mtimeMs === m0 && again.body.equals(bw.body));
  const bad = await raw("/api/library/look/nope"), deep = await raw("/api/library/look/bw/x");
  check("  an item not in the library, or a longer path, is not_found", [bad, deep].every((r) => r.status === 404 && JSON.parse(r.body.toString()).error.code === "not_found"), [bad.status, deep.status]);
  check("  no scratch project is left in .agentcut/tmp", !readdirSync(join(dir, ".agentcut", "tmp")).some((n) => n.startsWith(`render-${process.pid}-`)));
}
// a sound effect to hear: the WAV the op would write for the same fields, made without writing anything
{
  const { sfxWav } = await import("../src/sfx.ts");
  const files = () => readdirSync(join(dir, "media")).join();
  const was = files(), got = await raw("/api/sfx?kind=pop&duration=0.2&variation=3&pitch=-2");
  check("/api/sfx: the effect as a WAV, nothing written", got.status === 200 && got.type === "audio/wav" && got.body.equals(sfxWav("pop", 0.2, 3, -2)) && files() === was, { status: got.status, bytes: got.body.length });
  const bad = await Promise.all(["kind=boom", "kind=pop&duration=9", "kind=pop&variation=x", ""].map(async (q) => { const r = await raw("/api/sfx?" + q); return [r.status, JSON.parse(r.body.toString()).error.code]; }));
  check("  unknown or out-of-range fields are refused", bad.every(([s, c]) => s !== 200 && (c === "bad_value" || c === "missing_arg")), bad);
}
// the person's own sound folders: only catalogued files are served, by id, and the folders are only read
{
  const lib = join(tmp, "own-sounds"), secret = join(tmp, "not-catalogued.wav");
  mkdirSync(lib, { recursive: true });
  ff("-f", "lavfi", "-i", "sine=f=500:duration=0.5", join(lib, "beep.wav"));
  ff("-f", "lavfi", "-i", "sine=f=500:duration=0.5", secret);
  const added = await jget("/api/sounds/add", { method: "POST", body: { path: lib } }), found = await jget("/api/sounds/find", { method: "POST", body: { query: "beep" } });
  const one = found.j.results?.[0], heard = await raw("/api/sounds/audio?id=" + one?.id);
  check("/api/sounds: a folder is named, searched and a result heard by id", added.status === 200 && found.j.total === 1 && heard.status === 200 && heard.type === "audio/wav" && heard.body.length > 40000, { added: added.j, found: found.j, status: heard.status });
  const refused = await Promise.all(["id=" + encodeURIComponent(secret), "id=../not-catalogued.wav", "path=" + encodeURIComponent(secret), ""].map(async (q) => { const r = await raw("/api/sounds/audio?" + q); return [r.status, JSON.parse(r.body.toString()).error.code]; }));
  const climbed = (await raw("/api/sounds/audio/%2e%2e/%2e%2e/etc/passwd")).status;
  check("  no path is taken from a request, and a traversal is refused", refused.every(([s]) => s === 404) && (climbed === 403 || climbed === 404), { refused, climbed });
  const other = await raw("/api/sounds/add", { method: "POST", body: { path: lib }, origin: "http://evil.example" });
  check("  another origin cannot name a folder", other.status === 403, other.status);
  await jget("/api/sounds/remove", { method: "POST", body: { path: lib } });
}
// the transcript panel's words: the engine's words of an asset in media seconds, kept in .agentcut/cache so the engine runs once per file version
{
  const bin = join(tmp, "asr-bin"), model = join(tmp, "asr.bin"), runs = join(tmp, "asr.runs");
  writeFileSync(model, "");
  fakeBin(bin, "whisper-cli", `${ARGS}fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");
if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify('{"result":{"language":"en"},"transcription":[{"text":" Hi","offsets":{"from":200,"to":500}},{"text":" there","offsets":{"from":600,"to":900}}]}')});`);
  const env = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = `${bin}${delimiter}${env.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = model;
  try {
    const t1 = await jget("/api/transcript", { method: "POST", body: { asset: toneId } }), t2 = await jget("/api/transcript", { method: "POST", body: { asset: toneId } });
    check("/api/transcript: the words of the asset in media seconds; asked again, the saved words without a second engine run",
      t1.j.ok && JSON.stringify(t1.j.words) === '[{"text":"Hi","start":0.2,"end":0.5},{"text":"there","start":0.6,"end":0.9}]' && JSON.stringify(t2.j.words) === JSON.stringify(t1.j.words)
      && readFileSync(runs, "utf8").trim().split("\n").length === 1 && readdirSync(join(dir, ".agentcut"), { recursive: true }).filter((n) => /^cache[\\/]words-/.test(String(n))).length === 1, { t1: t1.j, runs: readFileSync(runs, "utf8") });
    const swept = await jget("/api/storage/clean", { method: "POST", body: {} }), t5 = await jget("/api/transcript", { method: "POST", body: { asset: toneId } });
    check("  the Storage panel's Clean up keeps them: the panel shows the same words, no second engine run",
      swept.j.ok && JSON.stringify(t5.j.words) === JSON.stringify(t1.j.words) && readFileSync(runs, "utf8").trim().split("\n").length === 1, { swept: swept.j, runs: readFileSync(runs, "utf8") });
    { // the panel's other Clean up: the area named in the body, previewed and then removed; an area there is not is refused
      const lut = join(tmp, "cache", "luts", "a".repeat(64) + ".cube"), clean = (body: Record<string, unknown>) => jget("/api/storage/clean", { method: "POST", body });
      mkdirSync(join(lut, ".."), { recursive: true }); writeFileSync(lut, "LUT");
      const dry = await clean({ area: "shared", dry_run: true }), there = existsSync(lut), wrong = await clean({ area: "nowhere" }), real = await clean({ area: "shared" });
      check("  /api/storage/clean area shared previews the user cache's LUTs, then removes them; an unknown area is bad_value",
        dry.j.ok && dry.j.dry_run === true && dry.j.files.includes(lut) && there && wrong.j.error?.code === "bad_value" && real.j.ok && real.j.files.includes(lut) && !existsSync(lut), { dry: dry.j, wrong: wrong.j, real: real.j });
    }
    const capd = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "add_captions", transcribe: toneId }], revision: (await api.info(dir)).revision } });
    const capWords = capd.j.ok ? (await api.info(dir, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === capd.j.results[0].id)?.words : null;
    check("  add_captions of that asset with no language or range uses the saved words: no second engine run",
      capd.status === 200 && JSON.stringify(capWords?.map((w: any) => w.text)) === '["Hi","there"]' && readFileSync(runs, "utf8").trim().split("\n").length === 1, { capd: capd.j, capWords, runs: readFileSync(runs, "utf8") });
    // words another model made are not this model's words: a different AGENTCUT_WHISPER_MODEL runs the engine again
    const model2 = join(tmp, "asr-large.bin");
    writeFileSync(model2, "");
    process.env.AGENTCUT_WHISPER_MODEL = model2;
    const cap2 = await jget("/api/ops", { method: "POST", body: { ops: [{ op: "add_captions", transcribe: toneId }], revision: (await api.info(dir)).revision } });
    check("  another whisper model set: add_captions does not reuse the words the first model saved (the engine runs again)",
      cap2.status === 200 && readFileSync(runs, "utf8").trim().split("\n").length === 2, { cap2: cap2.j, runs: readFileSync(runs, "utf8") });
    const ran = () => readFileSync(runs, "utf8").trim().split("\n").length, panel = () => jget("/api/transcript", { method: "POST", body: { asset: toneId } });
    const t3 = await panel(), ran3 = ran(), idx = await api.moments.index(dir, { assets: [toneId], words: true }), ran4 = ran();
    check("  the Transcript panel runs that model too and saves its words; index_moments then keeps them",
      t3.j.ok && ran3 === 3 && idx.words.kept.join() === toneId && ran4 === 3, { t3: t3.j, ran3, words: idx.words, ran4 });
    process.env.AGENTCUT_WHISPER_MODEL = model;
    const idx2 = await api.moments.index(dir, { assets: [toneId], words: true });
    check("  the first model again: index_moments transcribes anew, not keeping the other model's words", idx2.words.transcribed.join() === toneId && ran() === 4, { words: idx2.words, runs: ran() });
    // no engine at all: nothing could make other words, so the saved ones are still shown
    const none = join(tmp, "no-engine-bin");
    mkdirSync(none); process.env.PATH = none; delete process.env.AGENTCUT_WHISPER_MODEL;
    const t4 = await panel();
    process.env.PATH = `${bin}${delimiter}${env.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = model;
    check("  with no transcription engine the panel still shows the saved words", t4.j.ok && t4.j.words?.length === 2 && ran() === 4, t4.j);
    const bad = await jget("/api/transcript", { method: "POST", body: { asset: 5 } });
    check("  a request without an asset id is bad_request", bad.status === 400 && bad.j.error.code === "bad_request", bad);
  } finally { process.env.PATH = env.PATH; if (env.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = env.model; }
}

// the transcript panel's suggested cuts: the server's answer is the one suggest_cuts gives, and its fillers are the ones remove_fillers cuts and leaves in
{
  const bin = join(tmp, "fill-bin"), model = join(tmp, "fill.bin"), talk = join(media, "fill-talk.mov"), proj = join(tmp, "fill-proj");
  writeFileSync(model, "");
  // tone bursts between pauses; the word times are off the sound, as engines' are
  const bursts = [[0.2, 0.6], [0.85, 1.15], [1.85, 2.05], [2.7, 3], [3.25, 4], [4.25, 4.85], [5.1, 5.4]];
  ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=6", "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*440*t)*(${bursts.map(([a, b]) => `between(t,${a},${b})`).join("+")})':s=48000:d=6`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", talk);
  const said = [["Hello", 200, 750], ["um", 750, 1250], ["uh", 1800, 2150], ["nhé", 2650, 3100], ["hmm", 3250, 3550], ["ok", 3550, 4000], ["ờ", 4200, 4900], ["bye", 5050, 5450]] as const;
  fakeBin(bin, "whisper-cli", `${ARGS}if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify(JSON.stringify({ result: { language: "en" }, transcription: said.map(([text, from, to]) => ({ text: " " + text, offsets: { from, to } })) }))});`);
  const env = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = `${bin}${delimiter}${env.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = model;
  let other: Awaited<ReturnType<typeof startUi>> | undefined;
  try {
    api.create(proj, { preset: "square" });
    await applyLatest(proj, [{ op: "add_clip", track: "main", src: talk, id: "whole" }, { op: "add_clip", track: "overlay", src: talk, id: "trimmed", at: 8, in: 1.3, duration: 2.7 },
      { op: "add_clip", track: "overlay", src: talk, id: "fast", at: 20, in: 0.9, speed: 2, duration: 2.1 }]);
    other = await startUi(proj, { port: 0 });
    const post = (path: string, body: unknown) => fetch(new URL(path, other!.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: (await r.json().catch(() => ({}))) as any }));
    const tl = (await api.info(proj, "json")).timeline, clips = tl.tracks.flatMap((t: any) => t.clips), asset = clips[0].asset;
    await post("/api/transcript", { asset });
    // the engine's times are of the audio with its pauses removed: the saved words get the media times this row is about
    const saved = join(proj, ".agentcut", "cache", readdirSync(join(proj, ".agentcut", "cache")).find((n) => n.startsWith("words-"))!);
    writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), words: said.map(([text, from, to]) => ({ text, start: from / 1000, end: to / 1000 })) }));
    const words = (await post("/api/transcript", { asset })).j.words, runs = await post("/api/speech-runs", { asset });
    check("/api/speech-runs: the stretches of sound between the pauses of an asset", runs.status === 200 && runs.j.speech?.length === bursts.length && runs.j.speech.every((r: number[], i: number) => Math.abs(r[0] - bursts[i][0]) < 0.01 && Math.abs(r[1] - bursts[i][1]) < 0.01), runs);
    const rows: any[] = [];
    let same = true, parity = true;
    for (const c of clips) {
      const page = await post("/api/suggest-cuts", { id: c.id });
      const { project: _, ...mine } = await api.suggestCuts(proj, c.id), { ok, project: __, ...theirs } = page.j;
      same &&= page.status === 200 && ok === true && JSON.stringify(theirs) === JSON.stringify(mine);
      const r = (await api.apply(proj, [{ op: "remove_fillers", id: c.id }], { dryRun: true, author: "ui-test" })).results[0] as any;
      const fillers = (l: any[]) => l.filter((x) => x.kind === "filler").flatMap((x) => x.text.split(" "));
      const shown = { cut: fillers(theirs.cuts ?? []), left: fillers(theirs.not_proposed ?? []) }, op = { cut: r.removed.map((w: any) => w.text), left: r.left_in.map((w: any) => w.text) };
      rows.push({ id: c.id, shown, op });
      parity &&= JSON.stringify(shown) === JSON.stringify(op);
    }
    check("/api/suggest-cuts answers what suggest_cuts answers: a whole clip, a trimmed one, one at speed 2", same, rows);
    check("  and the fillers it lists are the ones remove_fillers cuts and leaves in", parity && rows[0].shown.cut.join() === "um,uh,ờ" && rows[0].shown.left.join() === "hmm" && rows[1].shown.cut.join() !== rows[0].shown.cut.join(), rows);
    const none = await post("/api/suggest-cuts", { id: "nope" });
    check("  a clip that is not there is refused by name", none.status >= 400 && none.j.ok === false && none.j.error?.code === "not_found", none);
    const bad = await post("/api/speech-runs", { asset: 5 });
    check("  a speech-runs request without an asset id is bad_request", bad.status === 400 && bad.j.error?.code === "bad_request", bad);
  } finally {
    other?.server.closeAllConnections?.(); other?.server.close();
    process.env.PATH = env.PATH; if (env.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = env.model;
  }
}

// ---------------------------------------------------------------- render job
console.log("render");
const job = (await jget("/api/render", { method: "POST", body: { play: true, start: 0, end: 1 } })).j;
let done: any = null;
for (let i = 0; i < 300 && !done; i++) { const s = (await jget(`/api/jobs/${job.id}`)).j; if (s.status !== "running") done = s; else await sleep(100); }
check("play render finishes", done?.status === "done" && typeof done.url === "string", done);
const vid2 = done?.url ? await raw(done.url) : null;
check("rendered preview served from previews/", vid2?.status === 200 && vid2.type === "video/mp4" && vid2.body.length > 1000);
const lsDir = await raw("/files/previews/ui");
check("a directory under previews/ answers 404 and the server keeps serving", lsDir.status === 404 && (await raw("/api/state")).status === 200, lsDir.status);
check("SSE reported the job", await waitJob(job.id));
{
  const fps = (await api.info(dir, "json")).timeline.settings.fps;
  const play = async (start: number, end: number) => (await jget("/api/render", { method: "POST", body: { play: true, start, end } })).j;
  const normalized = await play(0.001, 1.001);
  check("play ranges in the same frame slots reuse the normalized cached range", normalized.status === "done" && normalized.url === done.url, normalized);
  const quick = () => jget("/api/render", { method: "POST", body: { play: true, quick: true, start: 0, end: 1 } }).then((r) => r.j);
  const initial = await quick();
  let preview = initial;
  for (let i = 0; i < 300 && preview.status === "running"; i++) { await sleep(50); preview = (await jget(`/api/jobs/${initial.id}`)).j; }
  const cached = await quick();
  check("quick Play uses a smaller video for the same range and caches it separately",
    preview.status === "done" && preview.url !== done.url && preview.result.frames === done.result.frames
      && preview.result.width < done.result.width && cached.status === "done" && cached.url === preview.url, { preview, cached });
  const next = await play(0, 1 + 1 / fps);
  let ended = next;
  for (let i = 0; i < 300 && ended.status === "running"; i++) { await sleep(50); ended = (await jget(`/api/jobs/${next.id}`)).j; }
  check("play ranges in different frame slots render exactly their normalized range", ended.status === "done" && ended.url !== done.url && ended.result.frames === fps + 1 && Math.abs(ended.result.range[1] - (1 + 1 / fps)) < 1e-6, ended);
  const empty = await play(0, 0.001), invalid = await play(-1, 1);
  check("play refuses empty normalized ranges and invalid starts before making jobs", empty.error?.code === "empty" && invalid.error?.code === "bad_value", { empty, invalid });
}
{ // a Play follows the files it draws, not only its revision and range: a source outside the project replaced in place (the same path, size, mtime and inode, no edit)
  // is played anew, picture and sound, also on an audio track and inside a compound; an unchanged one is still the cached file; a source gone is not served from the cache
  const dirC = join(tmp, "play-source"), vid = join(media, "swap.avi"), voice = join(media, "swap-voice.wav"), inner = join(media, "swap-inner.avi");
  const sound = (tone: boolean) => tone ? "sine=f=440:r=48000:d=1" : "anullsrc=r=48000:cl=mono";
  const av = (out: string, color: string, tone: boolean) => ff("-f", "lavfi", "-i", `color=c=${color}:s=160x120:r=30:d=1`, "-f", "lavfi", "-i", sound(tone), "-t", "1", "-ac", "1", "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
  const wav = (out: string, tone: boolean) => ff("-f", "lavfi", "-i", sound(tone), "-t", "1", "-ac", "1", "-c:a", "pcm_s16le", out);
  av(vid, "red", true); av(inner, "green", false); wav(voice, false);
  /** the file's bytes rewritten where it is (its inode kept) and its mtime set back: only its change time tells, once it has moved */
  const swap = async (file: string, make: (out: string) => void) => {
    const sec = Math.floor(Date.now() / 1000) - 60; utimesSync(file, sec, sec);
    const next = file.replace(/(\.\w+)$/, "-next$1");
    make(next); const bytes = readFileSync(next); rmSync(next);
    const was = await rewriteInPlace(file, () => writeFileSync(file, bytes), sec), now = statSync(file);
    return now.size === was.size && now.mtimeMs === was.mtimeMs && now.ino === was.ino;
  };
  const rgb = (file: string, t: number) => [...spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout] as number[];
  const peak = (file: string) => { const b = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-f", "s16le", "-"]).stdout as Buffer; let m = 0; for (let i = 0; i + 1 < b.length; i += 2) m = Math.max(m, Math.abs(b.readInt16LE(i))); return m / 32768; };
  const hue = ([r, g, b]: number[]) => r > 150 && g > 150 && b < 90 ? "yellow" : r > 150 && g < 90 && b < 90 ? "red" : b > 150 && r < 90 ? "blue" : g > 100 && r < 90 && b < 90 ? "green" : JSON.stringify([r, g, b]);
  api.create(dirC, { preset: "720p" });
  await applyLatest(dirC, [{ op: "add_clip", track: "main", src: vid, duration: 1 }, { op: "add_clip", track: "main", src: inner, duration: 1 }, { op: "add_clip", track: "voice", src: voice, at: 0, duration: 1 }]);
  await applyLatest(dirC, [{ op: "make_compound", ids: ["main#1"] }]);
  const uc = await startUi(dirC, { port: 0 }), rev = (await api.info(dirC)).revision;
  try {
    const ask = async (start: number, end: number, quick = false) => (await jget("/api/render", { method: "POST", port: uc.port, body: { play: true, quick, start, end } })).j;
    const ended = async (j: any) => { let s = j; for (let i = 0; i < 400 && s.status === "running"; i++) { await sleep(50); s = (await jget(`/api/jobs/${j.id}`, { port: uc.port })).j; } return s; };
    const play = async (start: number, end: number, quick = false) => { const j = await ask(start, end, quick), s = await ended(j); return { asked: j.status, status: s.status, out: s.result?.output as string | undefined, error: s.error?.code }; };
    const seen = (r: { out?: string }) => (r.out ? { picture: hue(rgb(r.out, 0.5)), peak: +peak(r.out).toFixed(3) } : null);
    const frame = async () => { const f = join(tmp, "play-source-frame.jpg"); writeFileSync(f, (await raw("/api/frame?t=0.5&scale=0.25", { port: uc.port })).body); return hue(rgb(f, 0)); };
    const before = await play(0, 1), quickBefore = await play(0, 1, true), frameBefore = await frame();
    const kept = await swap(vid, (o) => av(o, "blue", false));
    const after = await play(0, 1), quickAfter = await play(0, 1, true), frameAfter = await frame();
    const looks = [seen(before), seen(after), seen(quickBefore), seen(quickAfter)];
    check("a Play of the same range and revision after its video source is replaced in place (same size, mtime and inode) shows the new picture and sound; a quick Play and a scrubbed frame too",
      kept && (await api.info(dirC)).revision === rev && before.status === "done" && after.asked === "running" && after.status === "done" && after.out !== before.out
        && looks[0]?.picture === "red" && looks[0]!.peak > 0.05 && looks[1]?.picture === "blue" && looks[1]!.peak < 0.01
        && quickAfter.asked === "running" && looks[2]?.picture === "red" && looks[3]?.picture === "blue" && frameBefore === "red" && frameAfter === "blue",
      { kept, before, after, quickBefore, quickAfter, looks, frameBefore, frameAfter });
    const again = await play(0, 1), quickAgain = await play(0, 1, true);
    check("  asked again with nothing changed: the cached file, at once", again.asked === "done" && again.out === after.out && quickAgain.asked === "done" && quickAgain.out === quickAfter.out, { again, quickAgain });
    const racing = await ask(0, 1 - 1 / 30), joined = await ask(0, 1 - 1 / 30), keptVoice = await swap(voice, (o) => wav(o, true)), raced = await ask(0, 1 - 1 / 30), voiced = await ended(raced);
    check("  an audio track's source replaced while a Play of its range renders: the same Play asked before joins, the one asked after neither joins nor reuses it, and has the new sound",
      keptVoice && joined.id === racing.id && joined.joined === true && raced.id !== racing.id && !raced.joined && voiced.status === "done" && peak(voiced.result.output) > 0.05,
      { keptVoice, racing: racing.id, joined, raced, voiced: voiced.status });
    await ended(racing);
    const nestedBefore = await play(1, 2), keptInner = await swap(inner, (o) => av(o, "yellow", false)), nestedAfter = await play(1, 2);
    check("  a source inside a compound replaced in place: the new picture", keptInner && seen(nestedBefore)?.picture === "green" && nestedAfter.asked === "running" && seen(nestedAfter)?.picture === "yellow",
      { nestedBefore, nestedAfter, looks: [seen(nestedBefore), seen(nestedAfter)] });
    rmSync(inner);
    const gone = await play(1, 2);
    check("  a source gone: the Play is not served from the cache", gone.asked === "running" && gone.status === "failed", gone);
  } finally { uc.server.closeAllConnections?.(); await new Promise((ok) => uc.server.close(ok)); await api.closeFrameCache(dirC); }
}
{ // a quick Play is streamed while it renders: the page opens /api/play/<id> before the job ends and reads a playable MP4 of the whole range from it;
  // a Play its last reader leaves is cancelled when none comes back within ui.ts PLAY_LEFT_MS (a page that stopped or seeked)
  const tone = join(media, "stream-tone.mp4"), dirS = join(tmp, "play-stream");
  ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", tone);
  api.create(dirS, { preset: "720p" });
  // the tone, then a still long enough that a Play of it is still rendering when its reader leaves
  await applyLatest(dirS, [{ op: "add_clip", track: "main", src: tone, duration: 6 }, { op: "add_clip", track: "main", src: tone, duration: 3600, loop: true }]);
  const us = await startUi(dirS, { port: 0 });
  try {
    const quick = async (start: number, end: number) => (await jget("/api/render", { method: "POST", port: us.port, body: { play: true, quick: true, start, end } })).j;
    const status = async (id: string) => (await jget(`/api/jobs/${id}`, { port: us.port })).j;
    const job = await quick(0, 6);
    const streamed = await raw(job.stream ?? "/api/play/none", { port: us.port });
    const after = await status(job.id);
    const out = join(tmp, "streamed.mp4");
    writeFileSync(out, streamed.body);
    const v = probeJson(out).streams ?? [];
    const dur = (k: string) => Number(v.find((x: any) => x.codec_type === k)?.duration);
    check("a quick Play streams its MP4 while it renders: the stream ends with the job done, and holds the whole range, picture and sound",
      job.status === "running" && job.stream === `/api/play/${job.id}` && streamed.status === 200 && streamed.type === "video/mp4" && after.status === "done"
        && Math.abs(dur("video") - 6) < 0.05 && Math.abs(dur("audio") - 6) < 0.1, { job, status: streamed.status, after: after.status, v });
    // the page's first picture waits for the first fragment: fragments of about 0.1 s, and an encoder that holds no frames back to reorder them
    const moofs = (() => { let n = 0; for (let at = 0; at + 8 <= streamed.body.length;) { const size = streamed.body.readUInt32BE(at); if (streamed.body.toString("latin1", at + 4, at + 8) === "moof") n++; if (size < 8) break; at += size; } return n; })();
    const reorder = Number(v.find((x: any) => x.codec_type === "video")?.has_b_frames);
    check("  its pictures come in fragments of about 0.1 s from an encoder with no reorder delay", moofs >= 6 / 0.15 && reorder === 0, { moofs, reorder });
    // a Play of one or two frames can be done (its part file renamed to the cached one) before or while its page opens the stream: the page still gets the whole file
    const tiny = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const j = await quick(i / 30, (i + 1 + (i % 2)) / 30), s = await raw(j.stream ?? "/api/play/none", { port: us.port }).catch((e) => ({ status: 0, body: Buffer.alloc(0), error: String(e?.code ?? e) }));
      await until(async () => (await status(j.id)).status !== "running", 10_000, 20);
      const st = await status(j.id);
      return { status: s.status, bytes: s.body.length, same: st.status === "done" && s.body.equals(readFileSync(st.result.output)) };
    }));
    check("  Plays of one or two frames opened as they finish: every stream answers 200 with the committed file", tiny.every((x) => x.status === 200 && x.same), tiny);
    const done = await raw(job.stream, { port: us.port });
    check("  a finished Play's stream is its file", done.status === 200 && done.body.equals(readFileSync(after.result.output)), { status: done.status, bytes: done.body.length });
    const left = await quick(6, 3606);
    await new Promise<void>((ok) => { const rq = request({ agent: false, host: "127.0.0.1", port: us.port, path: left.stream, headers: { host: `127.0.0.1:${us.port}` } }, (res) => { res.once("data", () => { rq.destroy(); ok(); }); }); rq.on("error", () => ok()); rq.end(); });
    await until(async () => (await status(left.id)).status !== "running", 45_000, 100);
    check("  a Play its last reader leaves is cancelled", (await status(left.id)).status === "cancelled", await status(left.id));

    // two pages read one Play: the first leaving does not stop it for the other
    const shared = await quick(6, 3606);
    const open = () => new Promise<import("node:http").ClientRequest>((ok) => { const rq = request({ agent: false, host: "127.0.0.1", port: us.port, path: shared.stream, headers: { host: `127.0.0.1:${us.port}` } }, (res) => { res.on("data", () => {}); res.once("data", () => ok(rq)); }); rq.on("error", () => {}); rq.end(); });
    const [r1, r2] = await Promise.all([open(), open()]);
    r1.destroy();
    // a reader waits for more bytes every 40 ms: each wait's abort listener goes when the wait ends, so a long read holds a bounded number (this server runs in this process)
    const ET = EventTarget.prototype, add = ET.addEventListener, del = ET.removeEventListener;
    let net = 0;
    ET.addEventListener = function (this: EventTarget, type: string, ...a: any[]) { if (type === "abort") net++; return (add as any).call(this, type, ...a); };
    ET.removeEventListener = function (this: EventTarget, type: string, ...a: any[]) { if (type === "abort") net--; return (del as any).call(this, type, ...a); };
    try { await sleep(2500); } finally { ET.addEventListener = add; ET.removeEventListener = del; }
    check("  a reader that waits ~60 times for the render holds no abort listener per wait", net < 10, { net });
    const still = await status(shared.id);
    r2.destroy();
    await until(async () => (await status(shared.id)).status !== "running", 45_000, 100);
    check("  a Play two pages read goes on when one leaves, and stops when the other does", still.status === "running" && (await status(shared.id)).status === "cancelled", { still: still.status, end: (await status(shared.id)).status });

    // Stop, then Play of the same range again: the job its reader left is joined while it renders, and its stream reads from its first byte
    const firstBytes = (path: string) => new Promise<{ rq: import("node:http").ClientRequest; head: Buffer }>((ok) => { const rq = request({ agent: false, host: "127.0.0.1", port: us.port, path, headers: { host: `127.0.0.1:${us.port}` } }, (res) => { res.once("data", (d: Buffer) => ok({ rq, head: d.subarray(0, 64) })); }); rq.on("error", () => {}); rq.end(); });
    const once1 = await quick(6, 3606), a = await firstBytes(once1.stream);
    a.rq.destroy();
    await sleep(1500);
    const again = await quick(6, 3606), b = await firstBytes(again.stream);
    check("  Play asked again for a range right after its reader left joins that render, and reads it from its start",
      again.id === once1.id && again.joined === true && again.status === "running" && b.head.equals(a.head) && (await status(once1.id)).status === "running", { once1: once1.id, again, same: b.head.equals(a.head) });
    // one unread Play at a time: after the second Stop, a Play of another range cancels the left one at once (no orphan beside the new render)
    b.rq.destroy();
    await sleep(300);
    const other = await quick(60, 3606), left2 = await status(once1.id);
    await until(async () => (await status(once1.id)).status !== "running", 5000, 50);
    check("  a Play of another range cancels a Play every reader left, without waiting for its timer", (await status(once1.id)).status === "cancelled" && other.id !== once1.id, { left2: left2.status, end: (await status(once1.id)).status });
    // and a new revision cancels it: what it renders would never be played again
    const o2 = await firstBytes(other.stream);
    o2.rq.destroy();
    await sleep(300);
    await applyLatest(dirS, [{ op: "add_marker", t: 1, label: "rev" }]);
    await until(async () => (await status(other.id)).status !== "running", 5000, 50);
    check("  a new revision cancels a Play every reader left", (await status(other.id)).status === "cancelled", await status(other.id));
  } finally { us.server.closeAllConnections?.(); await new Promise((ok) => us.server.close(ok)); }
}

{ // the history panel undoes back to an entry: steps on /api/undo and /api/redo; the review panel runs review
  await applyLatest(dir, [{ op: "add_marker", t: 0.11, label: "h1" }]);
  await applyLatest(dir, [{ op: "add_marker", t: 0.12, label: "h2" }]);
  const labels = () => (JSON.parse(readFileSync(join(dir, "project.json"), "utf8")).markers ?? []).map((m: any) => m.label);
  const r1 = (await api.info(dir)).revision;
  const bad = await jget("/api/undo", { method: "POST", body: { revision: r1, steps: 0 } });
  const two = await jget("/api/undo", { method: "POST", body: { revision: r1, steps: 2 } });
  check("undo with steps 2 undoes the two newest entries in one call (the revision moves once per entry); steps 0 is bad_value", bad.j.error?.code === "bad_value" && two.j.ok && two.j.done === 2 && two.j.revision === r1 + 2
    && !labels().includes("h1") && !labels().includes("h2"), { bad: bad.j.error, two: two.j, labels: labels() });
  const back = await jget("/api/redo", { method: "POST", body: { revision: two.j.revision, steps: 2 } });
  check("  and redo with steps 2 brings both back", back.j.done === 2 && labels().includes("h1") && labels().includes("h2"), back.j);
  const rv = await jget("/api/review", { method: "POST", body: {} });
  check("/api/review answers review's findings and the revision it read", rv.j.ok && Array.isArray(rv.j.findings) && typeof rv.j.clean === "boolean" && rv.j.revision === (await api.info(dir)).revision, rv.j);
  // the findings carry the revision of the timeline review loaded, not one read before it started (the UI reads it after queueing for a compute slot)
  const before = (await api.info(dir)).revision, seen = (await api.review(dir)) as any, moved = await applyLatest(dir, [{ op: "add_marker", t: 0.13, label: "h3" }]), after = (await api.review(dir)) as any;
  check("api.review labels its findings with the revision it computed them from (CLI, MCP and UI alike)", seen.revision === before && after.revision > seen.revision && after.revision === (await api.info(dir)).revision, { seen: seen.revision, after: after.revision, moved });
}
{ // the export dialog: a format from the list, the file named by the server in renders/, the result with its QA
  const bad = await jget("/api/render", { method: "POST", body: { format: ".txt" } }), path = await jget("/api/render", { method: "POST", body: { format: "../x.mp4" } });
  check("an export format outside the list is bad_value, before any job", bad.status === 422 && bad.j.error?.code === "bad_value" && path.j.error?.code === "bad_value", [bad.j, path.j]);
  let ex = (await jget("/api/render", { method: "POST", body: { format: ".webm", quality: "draft", start: 0, end: 0.5 } })).j;
  for (let i = 0; i < 600 && ex.status === "running"; i++) { await sleep(100); ex = (await jget(`/api/jobs/${ex.id}`)).j; }
  check("an export writes the chosen format into renders/ and its result carries the QA of the written file", ex.status === "done" && /^\/files\/renders\/[^/]+\.webm$/.test(ex.url) && ex.result.qa?.ok === true
    && (await raw(ex.url)).type === "video/webm", { status: ex.status, url: ex.url, qa: ex.result?.qa, error: ex.error });
  // an .m4v export is of the MP4 family: served as video/mp4 whole and by range, and the file ffmpeg wrote is an M4V-branded MP4 holding H.264 with its index first
  let m4v = (await jget("/api/render", { method: "POST", body: { format: ".m4v", quality: "draft", start: 0, end: 0.5 } })).j;
  for (let i = 0; i < 600 && m4v.status === "running"; i++) { await sleep(100); m4v = (await jget(`/api/jobs/${m4v.id}`)).j; }
  const whole = m4v.url ? await raw(m4v.url) : null, part = m4v.url ? await raw(m4v.url, { headers: { range: "bytes=0-99" } }) : null;
  const m4vProbe = m4v.result?.output ? JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=format_name", "-of", "json", m4v.result.output], { encoding: "utf8" }).stdout) : null;
  check("an .m4v export is served as video/mp4, whole and by range, and is an M4V-branded MP4 of H.264 with its index first",
    m4v.status === "done" && /^\/files\/renders\/[^/]+\.m4v$/.test(m4v.url) && whole?.status === 200 && whole.type === "video/mp4" && part?.status === 206 && part.type === "video/mp4" && part.body.length === 100
    && whole.body.subarray(8, 12).toString("latin1") === "M4V " && whole.body.indexOf("moov") < whole.body.indexOf("mdat")
    && m4vProbe?.streams.map((s: any) => s.codec_name).join() === "h264" && /mp4/.test(m4vProbe.format.format_name),
    { status: m4v.status, url: m4v.url, error: m4v.error, type: whole?.type, range: [part?.status, part?.type], brand: whole?.body.subarray(8, 12).toString("latin1"), probe: m4vProbe });
}

// ---------------------------------------------------------------- not_prepared: hint + prepare job
console.log("prepare");
const fake = fakePath(join(tmp, "fake-uv"));
writeFake(fake, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 1 }));
`);
process.env.AGENTCUT_UV = fake;
await applyLatest(dir, [{ op: "remove_background", id: vid.id }]);
const np = await jget("/api/frame?t=0.5&scale=0.25");
check("frame of an unprepared project -> 422 not_prepared with hint", np.status === 422 && np.j.error.code === "not_prepared" && /prepare/.test(np.j.error.hint), np);
const npFar = await jget("/api/frame?t=9999&scale=0.25");
check("a time outside an unprepared timeline is refused for the time first, as an uncached frame is", npFar.j.error?.code !== "not_prepared", npFar);
check("page offers the Prepare action for not_prepared", pageJs.body.toString().includes("/api/prepare"));
const pj = (await jget("/api/prepare", { method: "POST", body: {} })).j;
const pj2 = (await jget("/api/prepare", { method: "POST", body: {} })).j;
check("prepare starts a job; a second request joins it, and is told it joined (the page that sent it does not own it)", pj.ok && pj.kind === "prepare" && !pj.joined && pj2.id === pj.id && pj2.joined === true, [pj, pj2]);
{
  const listed = (await jget("/api/jobs")).j;
  check("GET /api/jobs lists the kept jobs, the running prepare among them, with no joined flag (the list is no request's own)", listed.ok && listed.jobs.some((x: any) => x.id === pj.id && x.kind === "prepare" && x.joined === undefined), listed);
}
let pdone: any = null;
for (let i = 0; i < 300 && !pdone; i++) { const s = (await jget(`/api/jobs/${pj.id}`)).j; if (s.status !== "running") pdone = s; else await sleep(100); }
check("prepare job finishes done with the result", pdone?.status === "done" && pdone.result?.ready === true, pdone);
check("SSE reported the prepare job", await waitJob(pj.id));
const after = await raw("/api/frame?t=0.5&scale=0.25");
check("frame succeeds after prepare", after.status === 200 && after.type === "image/jpeg", after.body.toString().slice(0, 200));

// a prepare that fails before it starts (project.json gone) lands in the job and frees the slot
const pf = join(dir, "project.json"), pfAway = join(dir, "project.json.away");
renameSync(pf, pfAway);
const fj = (await jget("/api/prepare", { method: "POST", body: {} })).j;
let fdone: any = null;
for (let i = 0; i < 100 && !fdone; i++) { const s = (await jget(`/api/jobs/${fj.id}`)).j; if (s.status !== "running") fdone = s; else await sleep(50); }
const fj2 = (await jget("/api/prepare", { method: "POST", body: {} })).j;
renameSync(pfAway, pf);
check("prepare that throws at once: the job fails with no_project", fj.kind === "prepare" && fdone?.status === "failed" && fdone.error?.code === "no_project", { fj, fdone });
check("  the slot is free: the next request is a new job", !!fj.id && fj2.kind === "prepare" && fj2.id !== fj.id, { fj, fj2 });

// download consent: the page names the models its dialog showed (allow_download: [names]); only those are fetched. Without it, or naming another model
// (the project changed after the dialog), the job fails with the model list and nothing runs
console.log("prepare consent");
{
  const log = join(tmp, "consent-uv.log"), capture = fakePath(join(tmp, "consent-uv"));
  writeFake(capture, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, process.argv.at(-1) + "\\n");
process.stderr.write("stopped before any fetch");
process.exit(1);
`);
  process.env.AGENTCUT_UV = capture;
  const dirC = join(tmp, "consent");
  api.create(dirC, { preset: "square" });
  await applyLatest(dirC, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 1 }]);
  const cid = JSON.parse(readFileSync(join(dirC, "project.json"), "utf8")).tracks.find((t: any) => t.id === "main").clips[0].id;
  await applyLatest(dirC, [{ op: "remove_background", id: cid, model: "u2net_human_seg" }]);
  const uc = await startUi(dirC, { port: 0 });
  const prep = async (o: { text?: string; origin?: string }) => {
    const r = await jget("/api/prepare", { method: "POST", port: uc.port, ...o });
    if (r.status !== 200) return r;
    for (let i = 0; i < 300; i++) { const s = (await jget(`/api/jobs/${r.j.id}`, { port: uc.port })).j; if (s.status !== "running") return { status: 200, j: s }; await sleep(50); }
    return r;
  };
  const runs = () => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  for (const [what, text] of [["no body", ""], ["{}", "{}"], ["[] (nothing agreed)", '{"allow_download":[]}'], ['["u2net"] (consent for another model)', '{"allow_download":["u2net"]}']] as const) {
    const r = await prep({ text });
    check(`prepare with allow_download ${what}: model_not_cached with the model list, the helper never runs`,
      r.j.status === "failed" && r.j.error?.code === "model_not_cached" && r.j.error.models?.[0]?.model === "u2net_human_seg" && r.j.error.models[0].approx_mb === 176 && runs().length === 0, r);
  }
  for (const [what, text] of [["true (no model named)", '{"allow_download":true}'], ['"true" (a string)', '{"allow_download":"true"}'], ["1", '{"allow_download":1}'], ["false", '{"allow_download":false}'], ["[1]", '{"allow_download":[1]}']] as const) {
    const r = await prep({ text });
    check(`prepare with allow_download ${what}: bad_request, nothing starts`, r.status === 400 && r.j.error?.code === "bad_request" && runs().length === 0, r);
  }
  const bad = await prep({ text: '{"allow_download":tru' });
  check("a malformed body is refused and nothing runs", bad.status === 400 && runs().length === 0, bad);
  const xo2 = await jget("/api/prepare", { method: "POST", port: uc.port, text: '{"allow_download":["u2net_human_seg"]}', origin: "http://evil.example" });
  check("cross-origin prepare with the flag -> 403, nothing runs", xo2.status === 403 && runs().length === 0, xo2);
  // the download is stubbed (no network): it records the URL and answers 404
  const realFetch = globalThis.fetch, asked: string[] = [];
  globalThis.fetch = (async (u: any) => { asked.push(String(u)); return new Response("no", { status: 404 }); }) as typeof fetch;
  const yes = await prep({ text: '{"allow_download":["u2net_human_seg"]}' }).finally(() => { globalThis.fetch = realFetch; });
  check("allow_download naming the missing model reaches the model download once (the pinned URL), and the helper is not started", asked.join() === (await import("../src/model.ts")).MATTE_PINS.u2net_human_seg.url && yes.j.status === "failed" && yes.j.error?.code === "model_download_failed" && runs().length === 0, { asked, runs: runs(), yes });
  uc.server.closeAllConnections?.();
  await new Promise((ok) => uc.server.close(ok));
}

// a long session does not keep every finished job: past JOBS_KEPT the earliest-ended finished ones answer not_found, a running one is never dropped
console.log("job retention");
{
  const bin = join(tmp, "stub-keep-bin"), started = join(tmp, "stub-keep.started");
  fakeBin(bin, "ffmpeg", `${ARGS}const line = args.join(" ");
if (line.includes("-version") || line.includes("-hide_banner")) ${passThrough(realBin("ffmpeg"))}
else { fs.writeFileSync(${JSON.stringify(started)}, ""); process.on("SIGTERM", () => process.exit(1)); setTimeout(() => {}, 60000); }`);
  const dirJ = join(tmp, "retention");
  api.create(dirJ, { preset: "720p" });
  await applyLatest(dirJ, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), at: 0, duration: 1 }]);
  const uj = await startUi(dirJ, { port: 0 });
  const get = (id: string) => jget(`/api/jobs/${id}`, { port: uj.port });
  const cancel = (id: string) => jget(`/api/jobs/${id}/cancel`, { method: "POST", port: uj.port, body: {} });
  const was = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${was}`;
  try {
    const held = (await jget("/api/render", { method: "POST", port: uj.port, body: { play: true, start: 0, end: 1 } })).j; // the oldest job, and running throughout
    for (let i = 0; i < 200 && !existsSync(started); i++) await sleep(50);
    const prepared = async () => { // nothing is pending, so a prepare settles at once
      const id = (await jget("/api/prepare", { method: "POST", port: uj.port, body: {} })).j.id;
      for (let k = 0; k < 200 && (await get(id)).j.status === "running"; k++) await sleep(20);
      return id;
    };
    const ids: string[] = [];
    for (let i = 0; i < JOBS_KEPT + 2; i++) ids.push(await prepared());
    const [oldest, oldestCancel, newest, running] = [await get(ids[0]), await cancel(ids[0]), await get(ids.at(-1)!), await get(held.id)];
    check(`the oldest of ${JOBS_KEPT + 2} finished jobs is forgotten: GET and cancel answer 404 not_found`, oldest.status === 404 && oldest.j.error?.code === "not_found" && oldestCancel.status === 404 && oldestCancel.j.error?.code === "not_found", { oldest, oldestCancel });
    check("  the newest finished job is kept", newest.status === 200 && newest.j.status === "done", newest);
    check("  a job still running is kept, older than all of them", existsSync(started) && running.status === 200 && running.j.status === "running", { started: existsSync(started), running });
    const stopped = await cancel(held.id); // the job that started first now ends last
    await prepared();
    const ended = await get(held.id);
    check("a job is kept by when it ended: the first started, ended after the others, still answers after the next job ends", stopped.j.status !== "running" && ended.status === 200 && ended.j.status === stopped.j.status, { ended, stopped });
    const pj = join(dirJ, "project.json"), saved = readFileSync(pj, "utf8"), realRandom = Math.random;
    let failed: any;
    try { // the project cannot be read: the play fails before it starts. Its client is never told a job id, so the row fixes the one the server draws ("i")
      writeFileSync(pj, "{"); Math.random = () => 0.5;
      failed = await jget("/api/render", { method: "POST", port: uj.port, body: { play: true, start: 0, end: 3 } });
    } finally { Math.random = realRandom; writeFileSync(pj, saved); }
    const [ghost, ghostCancel] = [await get("i"), await cancel("i")];
    check("a play request that fails before it starts leaves no job: GET and cancel on it answer 404 not_found", failed.status >= 400 && failed.j.ok === false && ghost.status === 404 && ghost.j.error?.code === "not_found" && ghostCancel.status === 404 && ghostCancel.j.error?.code === "not_found", { failed, ghost, ghostCancel });
    mkdirSync(join(dirJ, "previews", "ui"), { recursive: true });
    const pJ = api.openProject(dirJ), tlJ = pJ.load();
    writeFileSync(join(dirJ, "previews", "ui", playName(pJ, tlJ, 0, tlJ.settings.fps, false)), "x"); // a cached range: a play on it is done at once, with no job end to follow
    const hits: string[] = [];
    for (let i = 0; i < JOBS_KEPT + 2; i++) hits.push((await jget("/api/render", { method: "POST", port: uj.port, body: { play: true, start: 0, end: 3 } })).j.id);
    const [firstHit, lastHit] = [await get(hits[0]), await get(hits.at(-1)!)];
    check(`the oldest of ${JOBS_KEPT + 2} plays answered from the cache is forgotten, the newest is kept`, firstHit.status === 404 && firstHit.j.error?.code === "not_found" && lastHit.status === 200 && lastHit.j.status === "done", { firstHit, lastHit });
  } finally { process.env.PATH = was; }
  uj.server.closeAllConnections?.();
  await new Promise((ok) => uj.server.close(ok));
}

// ---------------------------------------------------------------- cancel a job
console.log("cancel");
{
  const big = join(media, "big.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30:duration=6", "-pix_fmt", "yuv420p", big);
  const dirK = join(tmp, "cancel");
  api.create(dirK, { preset: "4k" });
  await applyLatest(dirK, [{ op: "add_clip", track: "main", src: big, at: 0, duration: 5.9 }]);
  const uk = await startUi(dirK, { port: 0 });
  const R = join(dirK, "renders"), left = () => (existsSync(R) ? readdirSync(R) : []);
  const events: any[] = [];
  const sse = request({ agent: false, host: "127.0.0.1", port: uk.port, path: "/api/events", headers: { host: `127.0.0.1:${uk.port}` } }, (res) => {
    let buf = "";
    res.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n\n")) >= 0) { const m = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, i)); buf = buf.slice(i + 2); if (m) events.push({ event: m[1], data: JSON.parse(m[2]) }); } });
  });
  sse.end();
  const poll = async (cond: () => unknown) => { for (let i = 0; i < 600 && !cond(); i++) await sleep(50); return !!cond(); };
  const j = (await jget("/api/render", { method: "POST", port: uk.port, body: {} })).j;
  const working = await poll(() => left().some((f) => f.includes(".part-")));
  const xo = await jget(`/api/jobs/${j.id}/cancel`, { method: "POST", port: uk.port, body: {}, origin: "http://evil.example" });
  const still = (await jget(`/api/jobs/${j.id}`, { port: uk.port })).j;
  check("cancel from another origin: 403, and the job keeps running", working && xo.status === 403 && still.status === "running", { working, xo, still });
  const c = await jget(`/api/jobs/${j.id}/cancel`, { method: "POST", port: uk.port, body: {} });
  const after = (await jget(`/api/jobs/${j.id}`, { port: uk.port })).j;
  check("POST /api/jobs/<id>/cancel stops the render: status cancelled with code aborted, and renders/ is empty when it replies", c.status === 200 && c.j.status === "cancelled" && c.j.error?.code === "aborted" && after.status === "cancelled" && !left().length, { c, after, left: left() });
  check("  the new status was pushed over SSE", await poll(() => events.some((e) => e.event === "job" && e.data.id === j.id && e.data.status === "cancelled")), events.filter((e) => e.event === "job").map((e) => e.data.status));
  const none = await jget("/api/jobs/nope/cancel", { method: "POST", port: uk.port, body: {} });
  const twice = await jget(`/api/jobs/${j.id}/cancel`, { method: "POST", port: uk.port, body: {} });
  check("cancel of an unknown job: 404; of a cancelled job: unchanged", none.status === 404 && twice.status === 200 && twice.j.status === "cancelled", { none, twice });
  // a play job asked for twice is one job: cancelling it stops it for both requests
  const p1 = (await jget("/api/render", { method: "POST", port: uk.port, body: { play: true, start: 0, end: 5 } })).j;
  const p2 = (await jget("/api/render", { method: "POST", port: uk.port, body: { play: true, start: 0, end: 5 } })).j;
  const PV = join(dirK, "previews", "ui"), played = () => (existsSync(PV) ? readdirSync(PV) : []);
  await poll(() => played().some((f) => f.includes(".part-")));
  const pc = await jget(`/api/jobs/${p1.id}/cancel`, { method: "POST", port: uk.port, body: {} });
  const shared = (await jget(`/api/jobs/${p2.id}`, { port: uk.port })).j;
  check("a play job shared by two requests is cancelled for both (the second request was told it joined)", p1.id === p2.id && !p1.joined && p2.joined === true && pc.j.status === "cancelled" && shared.status === "cancelled" && !played().length, { p1: p1.id, p2: p2.id, pc, shared });
  // a cancel takes effect until the output is written: with the loudness pass held by a stand-in ffmpeg on PATH, the cancel gives a done job with the output
  {
    const bin = join(tmp, "stub-bin"), mark = join(tmp, "stub-loud.mark"), tone = join(media, "with-audio.mp4");
    fakeBin(bin, "ffmpeg", `${ARGS}if (args.join(" ").includes("ebur128")) { fs.writeFileSync(${JSON.stringify(mark)}, ""); setTimeout(() => {}, 60000); }
else ${passThrough(realBin("ffmpeg"))}`);
    ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2", "-shortest", "-pix_fmt", "yuv420p", tone);
    const dirE = join(tmp, "cancel-extras");
    api.create(dirE, { preset: "720p" });
    await applyLatest(dirE, [{ op: "add_clip", track: "main", src: tone, at: 0, duration: 2 }]);
    const ue = await startUi(dirE, { port: 0 });
    const was = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${was}`;
    try {
      const e = (await jget("/api/render", { method: "POST", port: ue.port, body: { draft: true } })).j;
      const held = await poll(() => existsSync(mark));
      const ec = await jget(`/api/jobs/${e.id}/cancel`, { method: "POST", port: ue.port, body: {} });
      check("UI cancel while the loudness pass runs: the job is done with its output; the loudness is skipped and marked", held && ec.status === 200 && ec.j.status === "done" && existsSync(ec.j.result?.output) && /skipped/.test(ec.j.result.loudness_error ?? "") && !ec.j.result.loudness, { held, ec });
    } finally { process.env.PATH = was; }
    ue.server.closeAllConnections?.();
    await new Promise((ok) => ue.server.close(ok));
  }
  // a play asked for again after its job was cancelled, while the old job is still stopping, is a new job (the old one reads cancelled and must not be joined);
  // a stand-in ffmpeg holds the render and records its pid; a holder it starts shares its output and lives 1 s past it, so the job takes 1 s to stop
  // after the stand-in is gone (a job ends when its child's output closes; that works the same where a stop cannot be caught, as on Windows). The holder
  // is detached: on Windows a child that is not is in its parent's job object and is killed with it
  {
    const bin = join(tmp, "stub-play-bin"), started = join(tmp, "stub-play.started"), tone = join(media, "with-audio.mp4");
    const holder = fakeBin(bin, "holder", `const pid = Number(process.argv[2]), alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
const t = setInterval(() => { if (!alive()) { clearInterval(t); setTimeout(() => process.exit(0), 1000); } }, 20);`);
    fakeBin(bin, "ffmpeg", `${ARGS}const line = args.join(" ");
if (line.includes("-version") || line.includes("-hide_banner")) ${passThrough(realBin("ffmpeg"))}
else {
  (await import("node:child_process")).spawn(${JSON.stringify(holder)}, [String(process.pid)], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
  fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
  setTimeout(() => {}, 60000);
}`);
    const dirP = join(tmp, "cancel-play-again");
    api.create(dirP, { preset: "720p" });
    await applyLatest(dirP, [{ op: "add_clip", track: "main", src: tone, at: 0, duration: 2 }]);
    const up = await startUi(dirP, { port: 0 });
    const was = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${was}`;
    const play = async () => (await jget("/api/render", { method: "POST", port: up.port, body: { play: true, start: 0, end: 1 } })).j;
    const status = async (id: string) => (await jget(`/api/jobs/${id}`, { port: up.port })).j.status;
    try {
      const old = await play();
      const startedPid = () => (existsSync(started) ? Number(readFileSync(started, "utf8")) : 0), held = await poll(() => startedPid() > 0);
      const cancelling = jget(`/api/jobs/${old.id}/cancel`, { method: "POST", port: up.port, body: {} }); // answers once the old job has stopped
      const pid = startedPid(), stopping = await poll(() => !isAlive(pid));
      const again = await play(), stillRunning = await status(old.id);
      const joined = await play();
      await cancelling;
      const fourth = await play();
      check("a play asked for again while its cancelled job is still stopping is a new job; later requests join the new job, also after the old one has ended",
        held && stopping && stillRunning === "running" && again.id !== old.id && joined.id === again.id && fourth.id === again.id, { held, stopping, stillRunning, old: old.id, again: again.id, joined: joined.id, fourth: fourth.id });
      await jget(`/api/jobs/${again.id}/cancel`, { method: "POST", port: up.port, body: {} });
    } finally { process.env.PATH = was; }
    up.server.closeAllConnections?.();
    await new Promise((ok) => up.server.close(ok));
  }
  // a cancel of a job that already failed replies ok:false (HTTP 200), as MCP cancel_job does
  {
    const gone = join(media, "gone.mp4"), dirF = join(tmp, "cancel-failed");
    writeFileSync(gone, readFileSync(join(media, "a.mp4")));
    api.create(dirF, { preset: "720p" });
    await applyLatest(dirF, [{ op: "add_clip", track: "main", src: gone, at: 0, duration: 1 }]);
    rmSync(gone);
    const uf = await startUi(dirF, { port: 0 });
    const f = (await jget("/api/render", { method: "POST", port: uf.port, body: {} })).j;
    const state = async () => (await jget(`/api/jobs/${f.id}`, { port: uf.port })).j.status;
    for (let i = 0; i < 200 && (await state()) === "running"; i++) await sleep(50);
    const failed = (await state()) === "failed";
    const fc = await jget(`/api/jobs/${f.id}/cancel`, { method: "POST", port: uf.port, body: {} });
    check("UI cancel of a job that already failed: HTTP 200, ok false, status failed", failed && fc.status === 200 && fc.j.ok === false && fc.j.status === "failed", { failed, fc });
    uf.server.closeAllConnections?.();
    await new Promise((ok) => uf.server.close(ok));
  }
  const UNDO = join(dirK, ".agentcut", "history", "undo"), undoCount = () => (existsSync(UNDO) ? readdirSync(UNDO).length : 0);
  const [rev0, undo0] = [api.openProject(dirK).load().revision, undoCount()];
  const emptyOps = await jget("/api/ops", { method: "POST", port: uk.port, body: { ops: [], revision: rev0 } });
  check("/api/ops with an empty list answers 200 with the same revision, applies no op and adds no undo entry", emptyOps.status === 200 && emptyOps.j.ok === true && emptyOps.j.results.length === 0 && emptyOps.j.revision === rev0 && api.openProject(dirK).load().revision === rev0 && undoCount() === undo0, { emptyOps, rev0, undo0 });
  sse.destroy();
  uk.server.closeAllConnections?.();
  await new Promise((ok) => uk.server.close(ok));
}

// an apply stops with its request: when the browser closes the connection during an analysis, the tool it runs is stopped and nothing is saved
{
  const dirA = join(tmp, "abort-apply"), binA = join(tmp, "bin-abort"), pidFile = join(tmp, "abort.pid"); // the stand-in piper records its pid and waits
  fakeBin(binA, "piper", `${ARGS}await hold(${JSON.stringify(pidFile)});`);
  api.create(dirA, { preset: "square" });
  const before = readFileSync(join(dirA, "project.json"), "utf8");
  const ua = await startUi(dirA, { port: 0 });
  const was = { PATH: process.env.PATH, AGENTCUT_PIPER_MODEL: process.env.AGENTCUT_PIPER_MODEL };
  process.env.PATH = `${binA}${delimiter}${was.PATH}`;
  process.env.AGENTCUT_PIPER_MODEL = join(media, "p.jpg");
  let pid = 0, aliveBefore = false, stopped = false;
  try {
    const rq = request({ agent: false, host: "127.0.0.1", port: ua.port, path: "/api/ops", method: "POST", headers: { host: `127.0.0.1:${ua.port}`, "content-type": "application/json" } });
    rq.on("error", () => { /* the socket is destroyed below */ });
    rq.end(JSON.stringify({ ops: [{ op: "add_voiceover", text: "Hello there.", voice: "piper" }], revision: 0 })); // dirA is a new project
    for (let i = 0; i < 200 && !pid; i++) { await sleep(25); try { pid = Number(readFileSync(pidFile, "utf8")) || 0; } catch { /* not started yet */ } }
    aliveBefore = pid > 0 && isAlive(pid);
    rq.destroy();
    for (let i = 0; i < 200 && !stopped; i++) { stopped = !isAlive(pid); if (!stopped) await sleep(25); }
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL"); // a child that outlived the bound is the failure; do not leave it running
  check("a UI apply stops its analysis when the request goes away, within 5 s", pid > 0 && aliveBefore && stopped, { pid, aliveBefore, stopped });
  check("the aborted apply saved nothing and the server keeps serving", readFileSync(join(dirA, "project.json"), "utf8") === before && (await raw("/api/state", { port: ua.port })).status === 200);
  // the same apply with the client connected is not aborted: the stand-in piper now writes its output and exits
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", join(tmp, "tone.wav"));
  fakeBin(binA, "piper", `${ARGS}if (after("--output_file")) fs.copyFileSync(${JSON.stringify(join(tmp, "tone.wav"))}, after("--output_file"));
fs.readFileSync(0);`);
  process.env.PATH = `${binA}${delimiter}${was.PATH}`;
  process.env.AGENTCUT_PIPER_MODEL = join(media, "p.jpg");
  const rev0 = (await api.info(dirA)).revision as number;
  let done: { status: number; j: any } | undefined;
  try { done = await jget("/api/ops", { method: "POST", port: ua.port, body: { ops: [{ op: "add_voiceover", text: "Hello there.", voice: "piper" }], revision: rev0 } }); }
  finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  check("a UI apply whose client stays connected completes and saves a revision", done?.status === 200 && (await api.info(dirA)).revision === rev0 + 1 && done.j.results?.[0]?.clip?.id, { status: done?.status, j: done?.j, rev0 });
  ua.server.closeAllConnections?.();
  await new Promise((ok) => ua.server.close(ok));
}

// default port 4810 taken: the message names the port (this listener may fail if something else already holds it, which also blocks startUi)
{
  const { createServer } = await import("node:net");
  const hold = createServer();
  await new Promise<void>((ok) => { hold.once("error", () => ok()); hold.listen(4810, "127.0.0.1", () => ok()); });
  const e: any = await startUi(dir).then(() => null, (x) => x);
  hold.close();
  check("default port in use -> port_in_use naming 4810", e?.code === "port_in_use" && /4810/.test(e.message) && !/undefined/.test(e.message), e && { code: e.code, message: e.message });
}

// the event stream over a state that cannot be read: it carries the named error and ends (the page shows an error event; an ended stream with no event is a blank page that reconnects without a word)
console.log("event stream over an unreadable history entry");
{
  const d = join(tmp, "unreadable-entry");
  api.create(d, { preset: "reels" });
  await applyLatest(d, [{ op: "add_marker", t: 1 }]);
  await applyLatest(d, [{ op: "add_marker", t: 2 }]);
  const us = await startUi(d, { port: 0 });
  await jget("/api/state", { port: us.port });
  const undoDir = join(d, ".agentcut", "history", "undo"), entry = join(undoDir, readdirSync(undoDir).sort().pop()!), name = basename(entry);
  const noRev = JSON.parse(readFileSync(entry, "utf8")); delete noRev.revision;
  writeFileSync(entry, JSON.stringify(noRev));
  /** GET /api/events: the head, the events seen, and whether the server ended the stream (the first `state` event also stops the read, as a page would have what it needs) */
  const stream = (port: number) => new Promise<{ status?: number; type: string; events: { event: string; data: any }[]; ended: boolean }>((ok) => {
    const out = { status: undefined as number | undefined, type: "", events: [] as { event: string; data: any }[], ended: false };
    const rq = request({ agent: false, host: "127.0.0.1", port, path: "/api/events", headers: { host: `127.0.0.1:${port}` } }, (res) => {
      out.status = res.statusCode; out.type = String(res.headers["content-type"]);
      let buf = "";
      res.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n\n")) >= 0) { const m = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, i)); buf = buf.slice(i + 2); if (m) out.events.push({ event: m[1], data: JSON.parse(m[2]) }); } if (out.events.some((e) => e.event === "state")) { rq.destroy(); ok(out); } });
      res.on("end", () => { out.ended = true; ok(out); });
    });
    rq.on("error", () => ok(out));
    setTimeout(() => { rq.destroy(); ok(out); }, 5000);
    rq.end();
  });
  const sj = await jget("/api/state", { port: us.port });
  check("/api/state over an entry with no revision: 400 bad_json naming the entry", sj.status === 400 && sj.j.error.code === "bad_json" && sj.j.error.message.includes(name), sj);
  const s1 = await stream(us.port);
  check("/api/events over the same entry: 200 event-stream, one `error` event with the same code and the entry's name, then the stream ends",
    s1.status === 200 && s1.type === "text/event-stream" && s1.events.length === 1 && s1.events[0].event === "error" && s1.events[0].data.code === "bad_json" && s1.events[0].data.message.includes(name) && s1.ended, s1);
  rmSync(entry);
  const s2 = await stream(us.port);
  check("a new stream after the entry is removed carries the state again", s2.events[0]?.event === "state" && typeof s2.events[0].data.revision === "number", s2);
  const pj = JSON.parse(readFileSync(join(d, "project.json"), "utf8")); delete pj.revision; writeFileSync(join(d, "project.json"), JSON.stringify(pj));
  const s3 = await stream(us.port);
  check("over a project.json with no valid revision the stream carries that file's own error and ends", s3.events.length === 1 && s3.events[0].event === "error" && s3.events[0].data.code === "bad_revision" && s3.ended, s3);
  us.server.closeAllConnections?.();
  await new Promise((ok) => us.server.close(ok));
}

{
  const d = join(tmp, "history-name-reuse");
  const created = api.create(d, { preset: "reels" });
  const first = await applyLatest(d, [{ op: "add_marker", t: 1 }], { label: "first edit" });
  const second = await applyLatest(d, [{ op: "add_marker", t: 2 }], { label: "second edit" });
  const undoDir = join(d, ".agentcut", "history", "undo");
  const reusedName = readdirSync(undoDir).sort().at(-1);
  const historyUi = await startUi(d, { port: 0 });
  await jget("/api/state", { port: historyUi.port });
  const undone = await jget("/api/undo", { method: "POST", body: { revision: second.revision }, port: historyUi.port });
  const replacement = await applyLatest(d, [{ op: "add_marker", t: 3 }], { label: "replacement edit" });
  const latest = await jget("/api/state", { port: historyUi.port });
  const currentName = readdirSync(undoDir).sort().at(-1);
  check("history cache follows a new entry reusing an undone filename and clears redo",
    reusedName === currentName && replacement.revision === undone.j.revision + 1
      && latest.j.history.undo.at(-1)?.label === "replacement edit" && latest.j.history.redo.length === 0,
  { reusedName, currentName, history: latest.j.history, revisions: [created.revision, first.revision, second.revision, undone.j.revision, replacement.revision] });
  historyUi.server.closeAllConnections?.();
  await new Promise((ok) => historyUi.server.close(ok));
}

// a listen that fails leaves nothing running: the child must end by itself (a live project.json watcher would keep it alive)
{
  const script = join(tmp, "listen-fails.ts");
  writeFileSync(script, `import { createServer } from "node:net";
const { startUi } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/ui.ts"))});
const hold = createServer();
await new Promise<void>((ok) => hold.listen(0, "127.0.0.1", ok));
const e: any = await startUi(process.argv[2], { port: (hold.address() as any).port }).then(() => null, (x: any) => x);
console.log(e?.code ?? "started");
hold.close();
`);
  const r = await new Promise<{ status: number | null; signal: string | null; out: string; err: string }>((ok) => { // async: the suite's own server keeps answering while the child lives
    const ch = spawn(process.execPath, [script, dir]);
    let out = "", err = "";
    ch.stdout.on("data", (c) => (out += c));
    ch.stderr.on("data", (c) => (err += c));
    const kill = setTimeout(() => ch.kill("SIGKILL"), 20000);
    ch.on("close", (status, signal) => { clearTimeout(kill); ok({ status, signal, out, err }); });
  });
  check("a listen that fails rejects with port_in_use and leaves no watcher behind (the process ends by itself)", r.status === 0 && r.out.trim() === "port_in_use", { status: r.status, signal: r.signal, out: r.out, err: r.err.slice(0, 200) });
}

// a client that goes away mid-stream: the server keeps serving and the file descriptor of the read stream is released
{
  mkdirSync(join(dir, "renders"), { recursive: true });
  writeFileSync(join(dir, "renders", "big.bin"), Buffer.alloc(64 * 1024 * 1024)); // far more than the socket buffers hold, so the stream is mid-read when the client leaves
  // open descriptors (Windows: the process's handle count, which a leaked read stream raises by one each, as it does the descriptor count elsewhere)
  const fds = () => {
    const n = process.platform === "win32"
      ? Number(spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).HandleCount`], { encoding: "utf8" }).stdout?.trim() || NaN)
      : readdirSync(existsSync("/proc/self/fd") ? "/proc/self/fd" : "/dev/fd").length;
    if (!(n > 0)) throw new Error(`no descriptor count (${n}): the leak row cannot measure`); // an empty reading must not pass as a steady 0
    return n;
  };
  await raw("/api/state"); // warm-up: lazily opened descriptors are in the baseline
  const settle = async () => { let n = fds(); for (let same = 0; same < 4;) { await sleep(100); const m = fds(); same = m === n ? same + 1 : 0; n = m; } return n; }; // until the count holds still
  const abort = () => new Promise<void>((ok, fail) => {
    const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/files/renders/big.bin", headers: { host: `127.0.0.1:${ui.port}`, range: "bytes=0-" } }, (res) => {
      res.once("data", () => { rq.destroy(); ok(); });
    });
    rq.on("error", () => {});
    rq.end();
    setTimeout(() => fail(new Error("no bytes")), 10000).unref();
  });
  const base = await settle(), N = 20;
  for (let i = 0; i < N; i++) await abort();
  const after = await settle();
  const again = await jget("/api/state");
  check(`${N} clients that leave mid-stream: their file descriptors are released`, after - base < N / 2, { base, after });
  check("  and the server keeps serving", again.status === 200 && again.j.ok === true, again.status);
    const badPlaced = await jget("/api/placed", { method: "POST", body: { id: "vid1", t: "nope" } });
    check("/api/placed with non-finite t is bad_request (400)", badPlaced.status === 400 && badPlaced.j.error?.code === "bad_request", badPlaced);
    const prevUp = process.env.AGENTCUT_UPLOAD_MAX_MB;
    process.env.AGENTCUT_UPLOAD_MAX_MB = "0.001"; // ~1 KiB limit
    try {
      const bigUp = await fetch(`http://127.0.0.1:${ui.port}/api/upload?name=big.png`, {
        method: "POST", headers: { "content-type": "application/octet-stream", origin: `http://127.0.0.1:${ui.port}` }, body: Buffer.alloc(4096),
      });
      const bigJson: any = await bigUp.json();
      check("/api/upload past AGENTCUT_UPLOAD_MAX_MB is refused with 413 too_large", bigUp.status === 413 && bigJson.error?.code === "too_large", { status: bigUp.status, bigJson });
    } finally {
      if (prevUp === undefined) delete process.env.AGENTCUT_UPLOAD_MAX_MB; else process.env.AGENTCUT_UPLOAD_MAX_MB = prevUp;
    }
    const fRes = await fetch(`http://127.0.0.1:${ui.port}/files/renders/big.bin`);
    check("/files/ sets sandbox CSP header", /sandbox/.test(fRes.headers.get("content-security-policy") ?? ""), fRes.headers.get("content-security-policy"));
    await fRes.arrayBuffer();
  rmSync(join(dir, "renders", "big.bin"));
}

// ---------------------------------------------------------------- chat limits: the scope a UI chat run may edit (changes.ts), enforced on every batch
console.log("chat scope");
{
  const { parseScope, scopeViolations } = await import("../src/changes.ts");
  const sd = join(tmp, "scope"), made = api.create(sd, { preset: "square" });
  // main (magnetic): c0 0-2, c1 2-4, c2 3.5-5.5 (its 0.5 s crossfade overlaps c1), c3 5.5-8.5; a title on c1, free overlays 0.5-1.5 and 4.5-5.5, a voice clip 7-8 (music ducks under it)
  await api.apply(sd, [
    { op: "add_clip", track: "main", type: "color", color: "#111111", duration: 2, id: "c0" },
    { op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2, id: "c1" },
    { op: "add_clip", track: "main", type: "color", color: "#333333", duration: 2, id: "c2", transition: { type: "crossfade", duration: 0.5 } },
    { op: "add_clip", track: "main", type: "color", color: "#444444", duration: 3, id: "c3" },
    { op: "add_clip", track: "text", text: "T", attach_to: "c1", offset: 0.2, duration: 1, id: "t1" },
    { op: "add_clip", track: "overlay", type: "color", color: "#ff0000", at: 4.5, duration: 1, id: "o1", size: ["20%", "20%"] },
    { op: "add_clip", track: "overlay", type: "color", color: "#00ff00", at: 0.5, duration: 1, id: "o2", size: ["20%", "20%"] },
    { op: "add_clip", track: "voice", src: join(media, "a.mp4"), at: 7, duration: 1, id: "v1" },
  ], { revision: made.revision });
  const disk = () => JSON.parse(readFileSync(join(sd, "project.json"), "utf8"));
  const tryApply = async (ops: any[], scope: any, dryRun = false) => {
    const rev = disk().revision;
    try { const r = await api.apply(sd, ops, dryRun ? { dryRun: true, scope } : { revision: rev, scope }); return { ok: true, r, rev }; }
    catch (e: any) { return { ok: false, code: e.code, message: e.message, rev, same: disk().revision === rev }; }
  };
  const refused = (x: any, re?: RegExp) => !x.ok && x.code === "out_of_scope" && x.same !== false && (!re || re.test(x.message));
  const range = { range: [4, 6.5] };
  const inside = await tryApply([{ op: "update_clip", id: "o1", set: { opacity: 0.5 } }], range);
  check("a scoped batch inside the range applies", inside.ok && disk().revision === inside.rev + 1, inside);
  const outside = await tryApply([{ op: "update_clip", id: "o2", set: { opacity: 0.5 } }], range);
  check("  a change to a clip outside the range is out_of_scope; nothing is written", refused(outside, /'o2'/), outside);
  const ripple = await tryApply([{ op: "trim_clip", id: "c1", trim_end: 0.5 }], { range: [2, 4.2] });
  check("  an indirect change counts: trimming c1 inside the range ripples c2, c3 (main is magnetic) and moves the attached title: refused, naming a moved clip",
    refused(ripple, /'c3'/), ripple);
  const crossfade = await tryApply([{ op: "update_clip", id: "c2", set: { color: "#999999" } }], { range: [4, 6] });
  check("  a clip whose transition plays before the range start reaches outside it: refused", refused(crossfade, /'c2'/), crossfade);
  const own = await tryApply([{ op: "update_clip", id: "c2", set: { color: "#999999" } }], { range: [3.5, 6] }, true);
  check("  a magnetic clip's transition plays from its own start: a range from there covers it", own.ok, own);
  {
    // a free track: p 0-2, c above it from 1.8 with a 0.5 s crossfade (1.8-2.3, past the end of p)
    const free = disk(), ov = free.tracks.find((t: any) => t.id === "overlay");
    ov.clips = [{ id: "p", type: "color", color: "#111111", start: 0, duration: 2 }, { id: "c", type: "color", color: "#222222", start: 1.8, duration: 3, transition: { type: "crossfade", duration: 0.5 } }];
    const without = structuredClone(free), recolored = structuredClone(free);
    without.tracks.find((t: any) => t.id === "overlay").clips.shift();
    recolored.tracks.find((t: any) => t.id === "overlay").clips[1].color = "#999999";
    const v = (after: any, scope: any) => scopeViolations(free, after, scope);
    const at = [v(recolored, { range: [1.8, 5] }), v(recolored, { range: [1.9, 5] })];
    check("  a free-track clip's transition plays from its own start too: a range from there covers it, a later one does not", at[0].length === 0 && at[1].length === 1, at);
    const past = v(without, { range: [0, 2.1] }), covered = v(without, { range: [0, 2.3] }), kept = v(without, { clips: ["c"] });
    check("  removing the clip a transition plays from changes the incoming clip until the transition ends: refused when that is outside the range or the clip is protected",
      past.length === 1 && /'c'.*1\.8-2\.3/.test(past[0]) && covered.length === 0 && kept.some((m) => /protected clip 'c'/.test(m)), { past, covered, kept });
  }
  const tail = await tryApply([{ op: "update_clip", id: "c3", set: { color: "#999999" } }], { range: [5.5, 9] });
  check("  ...and the same edit with the range covering the clip applies", tail.ok, tail);
  const prot = await tryApply([{ op: "update_clip", id: "o1", set: { opacity: 0.4 } }], { clips: ["o1"] });
  const protTrack = await tryApply([{ op: "add_clip", track: "overlay", type: "color", color: "#0000ff", at: 9, duration: 1 }], { tracks: ["overlay"] });
  const elsewhere = await tryApply([{ op: "add_clip", track: "text", text: "X", at: 9, duration: 1 }], { clips: ["o1"], tracks: ["overlay"] });
  check("  a protected clip and a clip on a protected track are refused; a clip elsewhere applies", refused(prot, /protected clip 'o1'/) && refused(protTrack, /protected track 'overlay'/) && elsewhere.ok, { prot, protTrack, elsewhere });
  const removeTarget = await tryApply([{ op: "remove_clip", id: "c1" }], { clips: ["t1"] });
  check("  removing a clip that a protected clip is attached to (it goes too) is refused", refused(removeTarget, /'t1'/), removeTarget);
  const duck = await tryApply([{ op: "update_clip", id: "v1", set: { volume: 0.8 } }], { range: [7, 8] });
  check("  a speech clip's ducking ramp reaches 0.25 s around it: a range that ends at its edges refuses it", refused(duck, /'v1'/), duck);
  const settings = await tryApply([{ op: "set_settings", background: "#101010" }], range);
  const trackSet = await tryApply([{ op: "update_track", id: "music", set: { volume: 0.5 } }], range);
  check("  project settings and a track's own settings apply to the whole timeline: refused under a range", refused(settings, /settings/) && refused(trackSet, /track 'music'/), { settings, trackSet });
  const dry = await tryApply([{ op: "update_clip", id: "o2", set: { opacity: 0.2 } }], range, true);
  check("  a dry run is checked too (a review-mode proposal is a dry run)", !dry.ok && dry.code === "out_of_scope", dry);
  const markerIn = await tryApply([{ op: "add_marker", t: 5, label: "in" }], range), markerOut = await tryApply([{ op: "add_marker", t: 1, label: "out" }], range);
  check("  a marker inside the range applies, one outside is refused", markerIn.ok && refused(markerOut, /marker/), { markerIn, markerOut });
  const bad = [{ range: [3, 2] }, { range: [-1, 2] }, { clips: "c1" }, { other: 1 }, [1]].map((s) => { try { parseScope(s); return "accepted"; } catch (e: any) { return e.code; } });
  check("parseScope refuses a malformed scope (bad_request); an empty one is no scope", bad.every((c) => c === "bad_request") && parseScope({}) === undefined && parseScope(null) === undefined, bad);
  const tl = disk(), moved = structuredClone(tl);
  const ov = moved.tracks.find((t: any) => t.id === "overlay");
  ov.clips.reverse();
  check("scopeViolations: reordering a free track (its draw order) changes both clips", scopeViolations(tl, moved, { clips: [ov.clips[0].id] }).length > 0);
  {
    // a protected compound: what plays inside it is part of its picture and sound
    const box = (id: string, color: string) => ({ id, type: "color", color, start: 0, duration: 2 });
    const cmp = { id: "cmp", type: "compound", start: 0, duration: 2, tracks: [{ id: "nested", kind: "video", clips: [box("kid", "red"), box("kid2", "blue")] }, { id: "nested2", kind: "video", clips: [] }] };
    const base = structuredClone(tl);
    base.tracks.find((t: any) => t.id === "overlay").clips.push(cmp);
    const edit = (f: (c: any) => void) => { const n = structuredClone(base); f(n.tracks.find((t: any) => t.id === "overlay").clips.find((c: any) => c.id === "cmp")); return scopeViolations(base, n, { clips: ["cmp"] }); };
    const nested = {
      child: edit((c) => { c.tracks[0].clips[0].color = "green"; }),
      hidden: edit((c) => { c.tracks[0].hidden = true; }),
      order: edit((c) => { c.tracks[0].clips.reverse(); }),
      tracks: edit((c) => { c.tracks.reverse(); }),
      added: edit((c) => { c.tracks[1].clips.push(box("kid3", "white")); }),
    };
    check("scopeViolations: a protected compound refuses a change to what plays inside it (a child, a nested track's visibility, draw order or tracks, an added child)",
      Object.values(nested).every((v) => v.some((m) => /protected clip 'cmp'/.test(m))), nested);
    const media = structuredClone(base), mc = media.tracks.find((t: any) => t.id === "overlay").clips.find((c: any) => c.id === "cmp");
    mc.tracks[0].clips.push({ id: "kv", type: "video", asset: "va", start: 0, duration: 2 });
    media.assets = { ...media.assets, va: { path: "/m/va.mp4", kind: "video", duration: 8 } };
    const note = structuredClone(media); note.assets.va.moments = [{ start: 5, end: 6, label: "test", by: "x" }];
    const relink = structuredClone(media); relink.assets.va.path = "/m/other.mp4";
    const notes = scopeViolations(media, note, { clips: ["cmp"] }), relinks = scopeViolations(media, relink, { clips: ["cmp"] });
    check("  ...but a label on the media it plays (annotate_moment) is not a change to its picture or sound; a relink is", notes.length === 0 && relinks.some((m) => /protected clip 'cmp'/.test(m)), { notes, relinks });
  }
  const untilEnd = await tryApply([{ op: "add_clip", track: "music", src: join(media, "a.mp4"), until_end: true, id: "bed", fade_out: 0.5 }], null);
  const longer = await tryApply([{ op: "add_clip", track: "overlay", type: "color", color: "#00ffff", at: 9.5, duration: 1.5 }], { range: [9, 11.5] });
  check("  an until_end bed follows the end: lengthening the timeline from inside the range changes only its tail, which plays in the range", untilEnd.ok && longer.ok, longer);
  // a relink changes the picture of every clip that uses the asset, with no clip field changed: those clips count as changed
  const { diffTimelines } = await import("../src/changes.ts");
  ff("-f", "lavfi", "-i", "color=c=blue:size=320x240", "-frames:v", "1", join(media, "p2.jpg"));
  const im = await tryApply([{ op: "add_clip", track: "overlay", src: join(media, "p.jpg"), at: 12, duration: 1, id: "im", size: ["20%", "20%"] }], null);
  const imAsset = (disk().tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "im") ?? {}).asset;
  const relinkOps = [{ op: "relink_asset", id: imAsset, path: join(media, "p2.jpg") }];
  const relinkProt = await tryApply(relinkOps, { clips: ["im"] }), relinkOut = await tryApply(relinkOps, { range: [0, 1] }), relinkIn = await tryApply(relinkOps, { range: [11.5, 13.5] }, true);
  check("  relinking an asset changes each clip that uses it: refused when one is protected or plays outside the range, allowed when they all play inside it",
    im.ok && refused(relinkProt, /protected clip 'im'/) && refused(relinkOut, /'im'/) && relinkIn.ok, { relinkProt, relinkOut, relinkIn });
  const original = disk(), longPath = "media/".repeat(14) + "p.jpg";
  original.assets[imAsset].path = longPath;
  const relinked = structuredClone(original); relinked.assets[imAsset].path = "elsewhere.jpg";
  const relinkDiff = diffTimelines(original, relinked).changes.find((c) => c.what === "assets");
  check("  ...and the activity diff names a relinked asset with its old and new file", !!relinkDiff?.fields?.some((f) => f.key === imAsset && f.before === JSON.stringify(longPath).slice(0, 79) + "…" && f.after === JSON.stringify("elsewhere.jpg")), relinkDiff);
  // a track's place in the list is its draw order: moving it changes how its clips composite, though no field changes
  const trackIds = disk().tracks.map((t: any) => t.id), moveText = [{ op: "move_track", id: "text", index: trackIds.indexOf("overlay") }];
  const reorder = await tryApply(moveText, { range: [4, 6.5] }), reorderProt = await tryApply(moveText, { tracks: ["text"] });
  const movedTracks = structuredClone(disk()); movedTracks.tracks.splice(trackIds.indexOf("overlay"), 0, ...movedTracks.tracks.splice(trackIds.indexOf("text"), 1));
  const orderDiff = diffTimelines(disk(), movedTracks).changes.filter((c) => c.what === "track" && c.fields?.some((f) => f.key === "index"));
  check("  moving a track (draw order) changes its clips: refused under a range they play outside and on a protected track; the diff names the new order",
    refused(reorder, /'t1'|track 'text'/) && refused(reorderProt, /protected/) && orderDiff.some((c) => c.id === "text"), { reorder, reorderProt, orderDiff });
  { // the activity diff (History, a review-mode proposal) sees inside a compound: its nested tracks' settings, which tracks it has, their draw order, and the clips' order on a track
    const box = (id: string, color: string) => ({ id, type: "color", color, start: 0, duration: 2 });
    const base = structuredClone(disk()), ov = base.tracks.find((t: any) => t.id === "overlay");
    ov.clips.push({ id: "cmpd", type: "compound", start: 0, duration: 2, tracks: [{ id: "nv", kind: "video", clips: [box("k1", "red"), box("k2", "blue")] }, { id: "nv2", kind: "video", clips: [] }, { id: "na", kind: "audio", clips: [] }] });
    const diff = (f: (c: any, tl: any) => void) => { const n = structuredClone(base); f(n.tracks.find((t: any) => t.id === "overlay").clips.find((c: any) => c.id === "cmpd"), n); return diffTimelines(base, n).changes; };
    const nested = (cs: any[], kind: string, id: string, key?: string) => cs.some((c) => c.what === "track" && c.kind === kind && c.id === id && c.inside === "cmpd" && (!key || c.fields?.some((f: any) => f.key === key)));
    const moved = (cs: any[], id: string) => cs.some((c) => c.what === "clip" && c.id === id && c.fields?.some((f: any) => f.key === "index"));
    const [o0, o1] = ov.clips.slice(0, 2).map((c: any) => c.id);
    const seen = {
      hidden: diff((c) => { c.tracks[0].hidden = true; }), muted: diff((c) => { c.tracks[2].muted = true; }), volume: diff((c) => { c.tracks[2].volume = 0.5; }),
      added: diff((c) => { c.tracks.push({ id: "nv3", kind: "video", clips: [] }); }), removed: diff((c) => { c.tracks.splice(1, 1); }),
      order: diff((c) => { c.tracks.splice(0, 2, c.tracks[1], c.tracks[0]); }), clips: diff((c) => { c.tracks[0].clips.reverse(); }),
      top: diff((_c, tl) => { const t = tl.tracks.find((x: any) => x.id === "overlay"); t.clips.splice(0, 2, t.clips[1], t.clips[0]); }),
    };
    check("the activity diff names a change inside a compound: a nested track hidden, muted, its volume, added, removed or moved in the draw order, and a clip moved in a track's draw order (inside it or on top)",
      nested(seen.hidden, "changed", "nv", "hidden") && nested(seen.muted, "changed", "na", "muted") && nested(seen.volume, "changed", "na", "volume") && nested(seen.added, "added", "nv3") && nested(seen.removed, "removed", "nv2")
      && nested(seen.order, "changed", "nv", "index") && moved(seen.clips, "k1") && seen.clips.some((c) => c.id === "k1" && c.inside === "cmpd") && moved(seen.top, o0) && moved(seen.top, o1), seen);
  }
  // a length that a clip's motion is spread over: a Ken Burns zoom over 10 s stretched to 12 s changes every frame, not only the new tail
  const kb = await tryApply([{ op: "add_clip", track: "overlay", type: "color", color: "#808080", at: 20, duration: 10, id: "kb", size: ["30%", "30%"], motion: "ken_burns" }], null);
  const kbLonger = await tryApply([{ op: "update_clip", id: "kb", set: { duration: 12 } }], { range: [29.5, 32] }); // the until_end bed's 0.5 s fade moves with the end too
  const exitLonger = await tryApply([{ op: "add_clip", track: "overlay", type: "color", color: "#808080", at: 40, duration: 4, id: "ex", size: ["30%", "30%"], exit: { type: "fade", duration: 1 } }], null);
  const exStretch = await tryApply([{ op: "update_clip", id: "ex", set: { duration: 5 } }], { range: [43.5, 46] }); // its 1 s exit moves from 43-44 to 44-45
  const plain = await tryApply([{ op: "add_clip", track: "overlay", type: "color", color: "#808080", at: 50, duration: 4, id: "pl", size: ["30%", "30%"] }], null);
  const plainStretch = await tryApply([{ op: "update_clip", id: "pl", set: { duration: 5 } }], { range: [53.5, 56] });
  check("  lengthening a clip whose picture depends on its length (motion over the clip, an exit animation) reaches its earlier frames: refused under a range of the new tail only; a still clip's new tail applies",
    kb.ok && refused(kbLonger, /'kb'/) && exitLonger.ok && refused(exStretch, /'ex'/) && plain.ok && plainStretch.ok, { kbLonger, exStretch, plainStretch });
}

// ---------------------------------------------------------------- chat only: a batch that names the clips it may change (changes.ts onlyViolations)
console.log("chat only");
{
  const { onlyViolations } = await import("../src/changes.ts");
  const od = join(tmp, "only"), made = api.create(od, { preset: "square" });
  ff("-f", "lavfi", "-i", "color=c=blue:size=320x240", "-frames:v", "1", join(media, "only2.jpg"));
  // main (magnetic): m0 0-2, m1 2-4, m2 3.5-5.5 (crossfade), a title attached to m1, a text following m2's length, free overlays o1 and o2 in time order, a bed to the end
  await api.apply(od, [
    { op: "add_clip", track: "main", type: "color", color: "#111111", duration: 2, id: "m0" },
    { op: "add_clip", track: "main", src: join(media, "p.jpg"), duration: 2, id: "m1" },
    { op: "add_clip", track: "main", type: "color", color: "#333333", duration: 2, id: "m2", transition: { type: "crossfade", duration: 0.5 } },
    { op: "add_clip", track: "text", text: "T", attach_to: "m1", offset: 0.2, duration: 1, id: "title" },
    { op: "add_clip", track: "text", text: "F", at: 6, match_duration: "m2", id: "follow" },
    { op: "add_clip", track: "overlay", type: "color", color: "#ff0000", at: 0.5, duration: 1, id: "o1", size: ["20%", "20%"] },
    { op: "add_clip", track: "overlay", type: "color", color: "#00ff00", at: 4.5, duration: 1, id: "o2", size: ["20%", "20%"] },
    { op: "add_clip", track: "music", src: join(media, "a.mp4"), until_end: true, id: "bed" },
    { op: "add_marker", t: 1, label: "here" },
  ], { revision: made.revision });
  const disk = () => JSON.parse(readFileSync(join(od, "project.json"), "utf8"));
  const run = async (ops: any[], only: unknown, o: Record<string, unknown> = {}) => {
    const before = readFileSync(join(od, "project.json"), "utf8");
    try { const r = await api.apply(od, ops, (o.dryRun ? { only, ...o } : { revision: disk().revision, only, ...o }) as any); return { ok: true as const, r }; }
    catch (e: any) { return { ok: false as const, code: e.code as string, message: e.message as string, hint: e.hint as string, same: readFileSync(join(od, "project.json"), "utf8") === before }; }
  };
  const undo = () => api.undo(od, 1, disk().revision);
  type Ran = Awaited<ReturnType<typeof run>>;
  const refused = (x: Ran, ...res: RegExp[]) => !x.ok && x.code === "out_of_scope" && x.same && res.every((re) => re.test(x.message));
  const allowed = async (ops: any[], only: string[]) => { const x = await run(ops, only); if (x.ok) await undo(); return x; };

  const trim = await allowed([{ op: "trim_clip", id: "m1", trim_end: 0.5 }], ["m1"]);
  check("trimming a named main-track clip applies: later clips shift, the attached title, the following length and the until_end bed only follow", trim.ok, trim);
  const other = await run([{ op: "update_clip", id: "m1", set: { opacity: 0.5 } }, { op: "update_clip", id: "o2", set: { opacity: 0.5 } }], ["m1"]);
  check("  an edit to a clip not named is out_of_scope, names it, says what to do; nothing is written",
    refused(other, /'o2'/) && !other.ok && !/'m1'/.test(other.message) && /only/.test(other.hint) && !/limited this chat/.test(other.hint), other);
  const order = await run([{ op: "move_clip", id: "m0", index: 2 }], ["m2"]);
  const among = await allowed([{ op: "move_clip", id: "m0", index: 2 }], ["m0"]);
  const track = await run([{ op: "move_clip", id: "o1", track: "text" }], []);
  check("  a named clip may be moved among the others; unnamed clips may not be reordered or moved to another track", among.ok && refused(order, /'m[01]'/) && refused(track, /'o1'.*track/), { among, order, track });
  const ripple = await run([{ op: "remove_clip", id: "o1", ripple: true }], ["o1"]);
  check("  a ripple that rewrites an unnamed free-track clip's own start is a change to it", refused(ripple, /'o2'/), ripple);
  const orphan = await run([{ op: "remove_clip", id: "m1" }], ["m1"]);
  const both = await allowed([{ op: "remove_clip", id: "m1" }], ["m1", "title"]);
  check("  removing a named clip takes its attached clip with it: refused unless that one is named too", refused(orphan, /'title'.*attached to 'm1'/) && both.ok, { orphan, both });
  const split = await allowed([{ op: "split_clip", id: "m1", at: 3 }], ["m1"]);
  const added = await allowed([{ op: "add_track", id: "extra", kind: "video" }, { op: "add_clip", track: "extra", type: "color", color: "#0000ff", at: 1, duration: 1 }, { op: "add_marker", t: 3, label: "new" }], []);
  const none = await run([{ op: "update_clip", id: "m0", set: { color: "#999999" } }], []);
  check("  new clips, the pieces of a split, a new track and a new marker are allowed; an empty list allows no change to an existing clip", split.ok && added.ok && refused(none, /'m0'/), { split, added, none });
  const settings = await run([{ op: "set_settings", background: "#101010" }], ["m0"]);
  const trackSet = await run([{ op: "update_track", id: "music", set: { volume: 0.5 } }], ["bed"]);
  const drawOrder = await run([{ op: "move_track", id: "overlay", index: 3 }], ["o1", "o2"]);
  const marker = await run([{ op: "clear_markers" }], []);
  check("  settings, an existing track's settings or draw order and existing markers cannot change under only",
    refused(settings, /settings/) && refused(trackSet, /track 'music'/) && refused(drawOrder, /draw order/) && refused(marker, /marker/), { settings, trackSet, drawOrder, marker });
  const asset = disk().tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "m1").asset;
  const relink = [{ op: "relink_asset", id: asset, path: join(media, "only2.jpg") }];
  const relinkNo = await run(relink, []), relinkYes = await allowed(relink, ["m1"]);
  const label = await allowed([{ op: "annotate_moment", asset, start: 0, end: 1, label: "blue" }], []);
  check("  a relink changes each clip that plays the file; a label for search changes none", refused(relinkNo, /'m1'/) && relinkYes.ok && label.ok, { relinkNo, relinkYes, label });
  const unknown = await run([{ op: "add_marker", t: 2 }], ["m1", "nope"]);
  const ref = await run([{ op: "add_marker", t: 2 }], ["main#0"]);
  const bad: Ran[] = [];
  for (const v of ["m1", [1], [""], { m1: true }]) bad.push(await run([{ op: "add_marker", t: 2 }], v));
  check("  an id that is not on the timeline (a ref too) is not_found, a malformed list bad_request, before anything happens",
    [unknown, ref].every((x) => !x.ok && x.code === "not_found" && x.same && !!x.hint) && bad.every((x) => !x.ok && x.code === "bad_request" && x.same), { unknown, ref, bad });
  const dry = await run([{ op: "update_clip", id: "m0", set: { color: "#999999" } }], ["m1"], { dryRun: true });
  let proposed: any;
  try { await api.propose(od, [{ op: "update_clip", id: "m0", set: { color: "#999999" } }], { revision: disk().revision, author: "x", only: ["m1"] }); proposed = "accepted"; } catch (e: any) { proposed = e.code; }
  const scoped = await run([{ op: "update_clip", id: "m0", set: { color: "#999999" } }], ["m0"], { scope: { clips: ["m0"] } });
  check("  a dry run and a proposal are checked too, and a chat scope still holds beside it", !dry.ok && dry.code === "out_of_scope" && proposed === "out_of_scope" && refused(scoped, /protected clip 'm0'/), { dry, proposed, scoped });

  // compounds: naming one covers what is inside; naming a clip inside covers that clip only
  const boxed = await run([{ op: "make_compound", ids: ["o1", "o2"], id: "cmp" }], ["o1", "o2"]);
  const expand = await allowed([{ op: "expand_compound", id: "cmp" }], ["cmp"]);
  const closed = await run([{ op: "expand_compound", id: "cmp" }], []);
  check("  a named compound covers its inside: it can be expanded; unnamed, it cannot", boxed.ok && expand.ok && refused(closed, /'cmp'/), { boxed, expand, closed });
  const { selectionNote } = await import("../src/changes.ts");
  const note = selectionNote(disk(), ["o2"], [0, 1]);
  check("  a selected clip inside a compound is described at its compound's time; a range lists the top-level clips that play in it",
    note.clips.length === 1 && note.clips[0].inside === "cmp" && note.clips[0].start === 0.5 && note.range!.clips.map((c) => c.id).sort().join() === "bed,cmp,m0", note);
  const base = disk(), edit = (f: (tracks: any[]) => void) => { const n = structuredClone(base); f(n.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "cmp").tracks); return n; };
  const one = edit((ts) => { ts[0].clips[0].color = "#abcdef"; }), two = edit((ts) => { for (const c of ts[0].clips) c.color = "#abcdef"; });
  const v = [onlyViolations(base, one, ["o1"]), onlyViolations(base, one, []), onlyViolations(base, two, ["o1"]), onlyViolations(base, two, ["cmp"])];
  check("  a clip named inside a compound may change there; its unnamed neighbour or an unnamed compound may not",
    v[0].length === 0 && v[1].some((m) => /'cmp'/.test(m)) && v[2].some((m) => /'o2'/.test(m)) && v[3].length === 0, v);
}

// ---------------------------------------------------------------- chat: the agent CLI (a stand-in claude here) on one message, its events to every page
console.log("chat");
{
  const { acpAllowed, chatLaunch, chatEvents, piEvents } = await import("../src/chat.ts");
  const claude = chatLaunch("claude", "/p/root", "/s", "s0"), a = claude.args, mcp = JSON.parse(claude.files[0][1]).mcpServers.agentcut;
  check("chatArgs: streamed JSON, no built-in tools, only the agentcut MCP server for the project, its tools allowed, the session resumed",
    a[0] === "-p" && a[1] === "--output-format" && a[a.indexOf("--output-format") + 1] === "stream-json" && a[a.indexOf("--tools") + 1] === "" && a.includes("--strict-mcp-config")
    && a[a.indexOf("--allowedTools") + 1] === "mcp__agentcut" && a[a.indexOf("--permission-mode") + 1] === "dontAsk" && a[a.indexOf("--resume") + 1] === "s0" && a[a.indexOf("--setting-sources") + 1] === "user"
    && claude.cwd === join("/s", "claude") && claude.files[0][0] === join(claude.cwd, "mcp.json") && a[a.indexOf("--mcp-config") + 1] === claude.files[0][0]
    && mcp.env.AGENTCUT_PROJECT === "/p/root" && existsSync(mcp.args[mcp.args.length - 1]) && mcp.args[mcp.args.length - 1].endsWith("mcp.ts"), a);
  const pi = chatLaunch("pi", "/p/root", "/s", "s0"), omp = chatLaunch("omp", "/p/root", "/s", "s0"), named = (f: [string, string][]) => f.map(([p, t]) => [p, JSON.parse(t).mcpServers.agentcut.env.AGENTCUT_PROJECT]);
  check("chatLaunch pi: a scratch folder whose .pi/mcp.json names the project's server, trusted for the run; only codemode and agentcut's tools; the session resumed",
    pi.cwd === join("/s", "pi") && JSON.stringify(named(pi.files)) === JSON.stringify([[join(pi.cwd, ".pi", "mcp.json"), "/p/root"]])
    && pi.args.includes("--approve") && pi.args[pi.args.indexOf("--tools") + 1] === "codemode,mcp__agentcut*" && pi.args[pi.args.indexOf("--mode") + 1] === "json" && pi.args[pi.args.indexOf("--session") + 1] === "s0", pi);
  check("chatLaunch omp: a scratch .mcp.json, no built-in tools or extensions; the session resumed",
    omp.cwd === join("/s", "omp") && JSON.stringify(named(omp.files)) === JSON.stringify([[join(omp.cwd, ".mcp.json"), "/p/root"]]) && omp.args.includes("--no-tools") && omp.args.includes("--no-extensions")
    && omp.args[omp.args.indexOf("--resume") + 1] === "s0", omp);
  const rv = { url: "http://127.0.0.1:1/api/chat/proposal", token: "t0" }, envOf = (f: [string, string][]) => JSON.parse(f[0][1]).mcpServers.agentcut.env;
  const cl = chatLaunch("claude", "/p/root", "/s", undefined, rv), cR = cl.args, piR = chatLaunch("pi", "/p/root", "/s", undefined, rv), ompR = chatLaunch("omp", "/p/root", "/s", undefined, rv);
  check("chatLaunch in review mode: each CLI's locked server gets the review address and token in its config, and the instructions say edits wait for review; without it neither",
    [envOf(cl.files), envOf(piR.files), envOf(ompR.files)].every((e) => e.AGENTCUT_REVIEW_URL === rv.url && e.AGENTCUT_REVIEW_TOKEN === "t0" && e.AGENTCUT_LOCK_PROJECT === "1")
    && /reviews each apply_ops/.test(cR[cR.indexOf("--append-system-prompt") + 1]) && /reviews each apply_ops/.test(piR.args[piR.args.indexOf("--append-system-prompt") + 1])
    && !cR.join().includes("t0") && envOf(pi.files).AGENTCUT_REVIEW_URL === undefined && !/reviews each/.test(a[a.indexOf("--append-system-prompt") + 1]), { cR, piR });
  const pe = (lines: unknown[]) => { const last = {}; return JSON.stringify(lines.flatMap((o) => piEvents(JSON.stringify(o), last))); };
  check("piEvents: the session, a finished assistant message's text and tool calls (server prefix dropped), tool results, the end with the session; a failed model request ends with its error",
    pe([{ type: "session", id: "p1" }, { type: "message_update" }, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "ok" }, { type: "toolCall", name: "mcp__agentcut_project_info", arguments: { a: 1 } }] } },
      { type: "message_end", message: { role: "toolResult", isError: true, content: [{ type: "text", text: "conflict" }] } }, { type: "agent_end" }])
      === '[{"kind":"session","session":"p1"},{"kind":"text","text":"ok"},{"kind":"tool","name":"project_info","input":{"a":1}},{"kind":"tool_result","ok":false,"text":"conflict"},{"kind":"done","session":"p1"}]'
    && pe([{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "quota", content: [] } }, { type: "agent_end" }]) === '[{"kind":"done","error":"quota"}]');
  check("acpAllowed: an agentcut MCP tool is allowed (name or devin _meta permissionRule); a shell command, a file write or another server's tool is not, whatever its title says",
    acpAllowed({ name: "mcp_agentcut_project_info" }) && acpAllowed({ name: "mcp__agentcut__apply_ops" })
    && acpAllowed({ _meta: { "cognition.ai/permissionRule": "mcp__agentcut__project_info" } })
    && !acpAllowed({ _meta: { "cognition.ai/permissionRule": "mcp__devin__ask" } })
    && !acpAllowed({ name: "run_command", _meta: { "cognition.ai/permissionRule": "mcp__agentcut__project_info" } })
    && !acpAllowed({ name: "run_command", title: "mcp_agentcut_x" }) && !acpAllowed({ name: "write_file" })
    && !acpAllowed({ name: "mcp_devin_ask" }) && !acpAllowed({ name: "mcp_agentcut_x; rm" }) && !acpAllowed({}));
  const ev = (o: unknown) => JSON.stringify(chatEvents(JSON.stringify(o)));
  check("chatEvents: the session, text and tool calls (server prefix dropped), tool results, the end; anything else is no event",
    ev({ type: "system", subtype: "init", session_id: "s1" }) === '[{"kind":"session","session":"s1"}]'
    && ev({ type: "assistant", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", name: "mcp__agentcut__apply_ops", input: { revision: 0 } }] } }) === '[{"kind":"text","text":"ok"},{"kind":"tool","name":"apply_ops","input":{"revision":0}}]'
    && ev({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "conflict" }] }] } }) === '[{"kind":"tool_result","ok":false,"text":"conflict"}]'
    && ev({ type: "result", subtype: "success", session_id: "s1", result: "done" }) === '[{"kind":"done","session":"s1"}]' && ev({ type: "rate_limit" }) === "[]" && JSON.stringify(chatEvents("not json")) === "[]");
  const outsideProject = (cwd: string) => !cwd.startsWith(realpathSync(dir));
  {
    const bin = join(tmp, "chat-bin"), argsFile = join(tmp, "chat.args"), slow = join(tmp, "chat.slow");
    // records its arguments (one a line), stdin and working folder, then prints JSON lines (or waits 30 s while `slow` exists)
    const agent = (argsAt: string, stdin: string | null, lines: object[], waitIf?: string) => `${ARGS}fs.writeFileSync(${JSON.stringify(argsAt)}, args.map((a) => a + "\\n").join(""));
${stdin ? `fs.writeFileSync(${JSON.stringify(stdin)}, fs.readFileSync(0));` : "fs.readFileSync(0);"}
fs.writeFileSync(${JSON.stringify(argsAt + ".cwd")}, fs.realpathSync(process.cwd()) + "\\n");
if (fs.existsSync(".pi/mcp.json")) fs.copyFileSync(".pi/mcp.json", ${JSON.stringify(argsAt + ".mcp")});
${waitIf ? `if (fs.existsSync(${JSON.stringify(waitIf)})) await new Promise((r) => setTimeout(r, 30000));\n` : ""}process.stdout.write(${JSON.stringify(lines.map((l) => JSON.stringify(l) + "\n").join(""))});`;
    fakeBin(bin, "claude", agent(argsFile, argsFile + ".msg", [{ type: "system", subtype: "init", session_id: "s1" }, { type: "assistant", message: { content: [{ type: "text", text: "Hello" }, { type: "tool_use", name: "mcp__agentcut__project_info", input: {} }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "rev 3" }] } }, { type: "result", subtype: "success", session_id: "s1", result: "Hello" }], slow));
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${PATH}`;
    try {
      const idle = async () => { for (let i = 0; i < 100; i++) { if (!(await jget("/api/chat")).j.busy) return true; await sleep(50); } return false; };
      const first = await jget("/api/chat", { method: "POST", body: { review: false, message: "- hi there" } });
      const got = (k: string) => waitEvent((e) => e.event === "chat" && e.data.kind === k);
      check("POST /api/chat runs the agent: the message, its text, tool call, tool result and end reach every page as chat events", first.j.ok && await got("user") && await got("text") && await got("tool") && await got("tool_result") && await got("done")
        && events.some((e) => e.event === "chat" && e.data.kind === "tool" && e.data.name === "project_info"), events.filter((e) => e.event === "chat").map((e) => e.data));
      // the page takes busy from the mode's news alone, so the run's end is told there and not only by its done event
      const lastUser = events.findLastIndex((e) => e.event === "chat" && e.data.kind === "user");
      check("  when the run ends the server says so on the stream (chatmode busy false after the user event), for a page whose stream came back mid-run", await waitEvent((e) => e.event === "chatmode" && e.data.busy === false && events.indexOf(e) > lastUser), events.slice(lastUser).map((e) => [e.event, e.data.kind ?? e.data.busy]));
      check("  outside the project, with the message on stdin (a leading '-' is not an option), and the next message resumes its session", await idle() && (await jget("/api/chat")).j.session === "s1"
        && readFileSync(argsFile + ".msg", "utf8") === "- hi there" && !readFileSync(argsFile, "utf8").includes("hi there") && outsideProject(readFileSync(argsFile + ".cwd", "utf8").trim()) && (await jget("/api/chat", { method: "POST", body: { review: false, message: "more" } })).j.ok && await idle()
        && readFileSync(argsFile, "utf8").includes("--resume\ns1\n"), readFileSync(argsFile, "utf8"));
      writeFileSync(slow, "");
      const run = await jget("/api/chat", { method: "POST", body: { review: false, message: "slow" } }), again = await jget("/api/chat", { method: "POST", body: { review: false, message: "x" } });
      check("  one run at a time: a second message while it answers is busy (409)", run.j.ok && again.status === 409 && again.j.error.code === "busy", again);
      const t0 = Date.now(), stop = await jget("/api/chat/stop", { method: "POST", body: {} });
      check("  stop ends the run at once and says so", stop.j.stopping === true && await idle() && Date.now() - t0 < 3000 && await waitEvent((e) => e.event === "chat" && e.data.kind === "done" && e.data.stopped === true));
      { // busy is ordered by seq: each start and end raises it and is told, so an answer read before one and arriving after it changes nothing
        // by path: the page's modules are typechecked with the DOM (src/ui/tsconfig.json), not with the tests
        const page = (m: string) => import(join(import.meta.dir, "../src/ui", m));
        const { onChatEvent, onChatMode } = await page("chat-events.ts"), { st } = await page("state.ts");
        const mode = async () => (await jget("/api/chat")).j;
        const before = await mode(), n = events.length;
        await jget("/api/chat", { method: "POST", body: { review: false, message: "slow" } });
        const during = await mode();
        await jget("/api/chat/stop", { method: "POST", body: {} });
        await idle();
        const after = await mode();
        const news = () => events.slice(n).filter((e) => e.event === "chatmode").map((e) => [e.data.busy, e.data.seq]);
        const told = await waitEvent(() => JSON.stringify(news()) === JSON.stringify([[true, during.seq], [false, after.seq]]));
        await waitEvent((e) => events.indexOf(e) >= n && e.event === "chat" && e.data.kind === "done");
        check("  seq rises when a run starts and when it ends, and the stream tells each", told && before.seq < during.seq && during.seq < after.seq, { before: before.seq, during: during.seq, after: after.seq, news: news() });
        const run = events.slice(n), ended = run.findIndex((e) => e.event === "chat" && e.data.kind === "done");
        const hear = (part: typeof run) => { for (const e of part) { if (e.event === "chat") onChatEvent(e.data); if (e.event === "chatmode") onChatMode(e.data); } };
        onChatMode(before);
        hear(run.slice(0, ended));
        onChatMode(before);
        const lateIdle = st.chat.busy;
        hear(run.slice(ended));
        onChatMode(during);
        check("  the page keeps the newer state when an older answer arrives late: busy after the start, idle after the end", lateIdle === true && st.chat.busy === false, { lateIdle, lateBusy: st.chat.busy });
        const next = await startUi(dir, { port: 0 }), fresh = (await jget("/api/chat", { port: next.port })).j;
        next.server.closeAllConnections?.();
        await new Promise((ok) => next.server.close(ok));
        check("  a restarted editor's news is newer than what a page heard from the one before, so a reconnected page takes it", fresh.seq > after.seq && fresh.proposal_seq > after.proposal_seq, { after: [after.seq, after.proposal_seq], fresh: [fresh.seq, fresh.proposal_seq] });
      }
      rmSync(slow);
      { // however a run ends, a page that has been told "done" can send the next message. This stand-in prints its end, then a text, and stays alive while `hold` exists:
        // once that text has reached the page the server has read the end, so whether it told the page "done" before the run was over is known, not timed
        const endsBin = join(tmp, "chat-ends-bin"), hold = join(tmp, "chat.hold"), end = (o: object) => JSON.stringify(JSON.stringify({ type: "result", session_id: "s1", ...o }) + "\n");
        fakeBin(endsBin, "claude", `import { existsSync, readFileSync } from "node:fs";
const msg = readFileSync(0, "utf8"), wait = async (f) => { while (existsSync(f)) await new Promise((r) => setTimeout(r, 20)); };
if (msg === "crash") process.exit(3);
if (msg === "stop me") await new Promise((r) => setTimeout(r, 30000));
process.stdout.write(msg === "fail" ? ${end({ subtype: "error", is_error: true, result: "it failed" })} : ${end({ subtype: "success", result: "ok" })});
process.stdout.write(${JSON.stringify(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "tail" }] } }) + "\n")});
await wait(${JSON.stringify(hold)});`);
        process.env.PATH = `${endsBin}${delimiter}${PATH}`;
        const send = (message: string) => jget("/api/chat", { method: "POST", body: { review: false, message } });
        const ends: Record<string, unknown> = {};
        for (const [message, how] of [["finish", (d: any) => !d.error && !d.stopped], ["fail", (d: any) => d.error === "it failed"], ["crash", (d: any) => /exited 3/.test(d.error)], ["stop me", (d: any) => d.stopped === true]] as const) {
          const n = events.length, chat = (kind: string) => events.slice(n).find((e) => e.event === "chat" && e.data.kind === kind), held = message === "finish" || message === "fail";
          if (held) writeFileSync(hold, "");
          const sent = await send(message);
          if (message === "stop me") await jget("/api/chat/stop", { method: "POST", body: {} });
          if (held) { await waitEvent(() => !!chat("text")); if (!chat("done")) rmSync(hold); }
          await waitEvent(() => !!chat("done"));
          const next = await send("next");
          rmSync(hold, { force: true });
          ends[message] = sent.j.ok && !!chat("done") && how(chat("done").data) && next.j.ok || { sent: sent.j, done: chat("done")?.data, next: next.j };
          await idle();
          if (next.j.ok) await waitEvent(() => events.slice(n).filter((e) => e.event === "chat" && e.data.kind === "done").length === 2); // the stream can lag behind the answer that says idle
        }
        check("  once the page is told a run is done, the next message is accepted, however it ended (its result, an error, a crash, a stop)", Object.values(ends).every((x) => x === true), ends);
        process.env.PATH = `${bin}${delimiter}${PATH}`;
      }
      const reset = await jget("/api/chat/reset", { method: "POST", body: {} }), empty = await jget("/api/chat", { method: "POST", body: { review: false, message: "  " } });
      check("  New chat forgets the session; an empty message is bad_request", reset.j.ok && (await jget("/api/chat")).j.session === null && empty.status === 400, empty.j);
      process.env.PATH = join(tmp, "no-agent-bin"); // a folder that does not exist: no program is found

      const none = await jget("/api/chat"), refused = await jget("/api/chat", { method: "POST", body: { review: false, message: "hi" } });
      const left = (await jget("/api/chat")).j;
      check("with no agent CLI on PATH the panel is told how to install one, and a message is missing_dependency; the chat is not left busy", none.j.available === false && /Claude Code \(claude\), pi, omp or devin/.test(none.j.hint) && refused.j.error?.code === "missing_dependency" && left.busy === false, [none.j, refused.j, left]);
    } finally { process.env.PATH = PATH; }
    // a start the reaper's guard refuses (here: a runtime dir with mode 0755) is an error of the call, thrown before anything starts, as a missing
    // CLI is: the page gets it as the POST's answer. A rejection after startChat answered `started` would go unhandled and end the editor. Run in a
    // child presented as linux (the guard is POSIX's), its own uid stubbed where the OS has none, with no reaper started yet. As linux, the
    // CLI lookup takes the name as given (no .exe), so a file named claude stands first on its PATH; the guard refuses before it would start
    {
      const rt = join(tmp, "chat-rt"), root = join(tmp, "chat-refused"), script = join(tmp, "chat-refused.ts"), named = join(tmp, "chat-refused-bin");
      mkdirSync(rt); mkdirSync(root); mkdirSync(named);
      writeFileSync(join(named, "claude"), "", { mode: 0o755 });
      writeFileSync(script, `import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
Object.defineProperty(process, "platform", { value: "linux" });
process.getuid ??= () => 4242;
const dir = join(${JSON.stringify(rt)}, "agentcut-" + process.getuid()); mkdirSync(dir); chmodSync(dir, 0o755);
process.env.XDG_RUNTIME_DIR = ${JSON.stringify(rt)};
let unhandled; process.on("unhandledRejection", (e) => { unhandled = e?.code ?? String(e); });
const { runChat } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/chat.ts"))});
let thrown, events = 0;
try { runChat("claude", ${JSON.stringify(root)}, ${JSON.stringify(rt)}, "hi", undefined, () => events++, new AbortController().signal).finally(() => {}); } catch (e) { thrown = e.code; }
await new Promise((r) => setTimeout(r, 300));
console.log(JSON.stringify({ thrown, unhandled, events }));
process.exit(0);
`);
      const r = spawnSync(process.execPath, ["--no-install", "--no-env-file", script], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${named}${delimiter}${bin}${delimiter}${PATH}` } });
      const j = (() => { try { return JSON.parse(r.stdout.trim().split("\n").at(-1)!); } catch { return { out: r.stdout.slice(-300), err: r.stderr.slice(-500) }; } })();
      check("a chat start the reaper's guard refuses (unsafe_runtime_dir) throws before anything starts, as a missing CLI does: no rejection left unhandled, no event",
        j.thrown === "unsafe_runtime_dir" && j.unhandled === undefined && j.events === 0, j);
    }
    // pi (a stand-in printing pi's JSON lines) in its scratch folder, its session resumed
    const piArgs = join(tmp, "pi.args");
    fakeBin(bin, "pi", agent(piArgs, null, [{ type: "session", id: "p1" }, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Pi here" }, { type: "toolCall", name: "codemode", arguments: { code: "x" } }] } },
      { type: "message_end", message: { role: "toolResult", isError: false, content: [{ type: "text", text: "rev 3" }] } }, { type: "agent_end" }]));
    process.env.PATH = `${bin}${delimiter}${PATH}`;
    try {
      const idle = async () => { for (let i = 0; i < 100; i++) { if (!(await jget("/api/chat")).j.busy) return true; await sleep(50); } return false; };
      const since = (n: number) => events.slice(n).filter((e) => e.event === "chat").map((e) => e.data);
      // the server is idle before the page's event stream has delivered the run's end: wait for that run's done event too, so no later wait takes it for its own
      const settled = async (n: number) => await idle() && await waitEvent((e) => events.indexOf(e) >= n && e.event === "chat" && e.data.kind === "done");
      const eng = await jget("/api/chat"), bad = await jget("/api/chat", { method: "POST", body: { review: false, message: "hi", cli: "bash" } });
      check("the panel lists the agent CLIs found on PATH; an unknown CLI is bad_request", eng.j.clis.includes("pi") && eng.j.clis.includes("claude") && bad.status === 400 && bad.j.error.code === "bad_request", [eng.j, bad.j]);
      const n = events.length;
      await jget("/api/chat", { method: "POST", body: { review: false, message: "hi", cli: "pi" } });
      check("POST /api/chat with cli pi: run in its scratch folder, whose .pi/mcp.json names this project's server; its text, tool call, result and end reach the page",
        await settled(n) && JSON.stringify(since(n).map((e) => e.kind)) === '["user","session","text","tool","tool_result","done"]' && since(n)[2].text === "Pi here"
        && outsideProject(readFileSync(piArgs + ".cwd", "utf8").trim()) && basename(readFileSync(piArgs + ".cwd", "utf8").trim()) === "pi" && JSON.parse(readFileSync(piArgs + ".mcp", "utf8")).mcpServers.agentcut.env.AGENTCUT_PROJECT === dir, since(n));
      const na1 = events.length;
      await jget("/api/chat", { method: "POST", body: { review: false, message: "again", cli: "pi" } });
      check("  the next pi message resumes its session", await settled(na1) && readFileSync(piArgs, "utf8").includes("--session\np1\n"), readFileSync(piArgs, "utf8"));
      const nw = events.length;
      await jget("/api/chat", { method: "POST", body: { review: false, message: "now claude", cli: "claude" } });
      check("  switching to claude starts a new conversation: pi's session is not resumed", await settled(nw) && !readFileSync(argsFile, "utf8").includes("--resume"), readFileSync(argsFile, "utf8"));
      // ACP child (devin) that exits immediately settles cleanly with done+error instead of hanging
      fakeBin(bin, "devin", "process.exit(1);");
      const nc = events.length;
      const crash = await jget("/api/chat", { method: "POST", body: { review: false, message: "crash", cli: "devin" } });
      check("  an ACP agent that exits immediately settles with done+error instead of hanging", crash.j.ok && await settled(nc) && since(nc).some((e) => e.kind === "done" && !!e.error), since(nc));
      { // a stand-in ACP agent (devin): it logs what the client sends and asks for what a real one may (permissions, a file read), so the whole JSON-RPC exchange of acpRun is pinned
        const acpLog = join(tmp, "acp.log"), noMode = join(tmp, "acp-no-mode");
        fakeBin(bin, "devin", `import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (o) => appendFileSync(${JSON.stringify(acpLog)}, JSON.stringify(o) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const waits = new Map(); let next = 100;
log({ cwd: process.cwd() });
const ask = (method, params) => new Promise((ok) => { const id = ++next; waits.set(id, ok); send({ id, method, params }); });
const modes = (cur) => ({ currentModeId: cur, availableModes: [{ id: "accept-edits", name: "Code" }, { id: "smart", name: "Smart" }, { id: "ask", name: "Ask" }] });
const update = (u) => send({ method: "session/update", params: { sessionId: "d1", update: u } });
createInterface({ input: process.stdin }).on("line", async (l) => {
  const m = JSON.parse(l);
  if (m.id !== undefined && !m.method) { log({ answer: m.id, result: m.result, error: m.error }); waits.get(m.id)?.(m); return; }
  log({ method: m.method, params: m.params });
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "d1", modes: modes("smart") } });
  if (m.method === "session/load") { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD REPLAY" } }); return send({ id: m.id, result: { modes: modes("accept-edits") } }); }
  if (m.method === "session/set_mode") return send(existsSync(${JSON.stringify(noMode)}) ? { id: m.id, error: { code: -32602, message: "no such mode" } } : { id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const opts = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }];
    await ask("session/request_permission", { sessionId: "d1", toolCall: { toolCallId: "p1", _meta: { "cognition.ai/permissionRule": "mcp__agentcut__project_info" } }, options: opts });
    await ask("session/request_permission", { sessionId: "d1", toolCall: { toolCallId: "p2", title: "mcp__agentcut__project_info", _meta: { "cognition.ai/permissionRule": "read" } }, options: opts });
    await ask("fs/read_text_file", { sessionId: "d1", path: "/etc/hosts" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from devin" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", _meta: {} });
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Calling project_info from agentcut", rawInput: { project: "x" }, _meta: { "cognition.ai/toolName": "mcp__agentcut__project_info" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "rev 3" });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`);
        const logged = () => readFileSync(acpLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const na = events.length;
        await jget("/api/chat/reset", { method: "POST", body: {} });
        await jget("/api/chat", { method: "POST", body: { review: false, message: "hi devin", cli: "devin" } });
        const done1 = await settled(na), l1 = logged(), first1 = since(na);
        const sent = (method: string) => l1.find((x) => x.method === method)?.params, started = l1.find((x) => "cwd" in x && !x.method)?.cwd, answer = (id: number) => l1.find((x) => x.answer === id);
        const srv = sent("session/new")?.mcpServers?.[0], env = Object.fromEntries((srv?.env ?? []).map((e: any) => [e.name, e.value]));
        check("ACP: initialize offers the agent no file system and no terminal; the agent process and its session run in the chat scratch folder with only the agentcut server, locked to this project; smart mode is switched to Code (accept-edits)",
          done1 && JSON.stringify(sent("initialize")?.clientCapabilities) === '{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}'
          && sent("session/new")?.mcpServers?.length === 1 && srv.name === "agentcut" && env.AGENTCUT_PROJECT === dir && env.AGENTCUT_LOCK_PROJECT === "1"
          && outsideProject(started) && basename(started) === "devin" && sent("session/new")?.cwd.endsWith(join(basename(dirname(started)), "devin")) && sent("session/set_mode")?.modeId === "accept-edits" && sent("session/prompt")?.prompt?.[0]?.text?.endsWith("hi devin"), l1);
        check("  an agentcut tool's permission is allowed once; another rule is rejected whatever its title says; a file read request is refused with -32601",
          answer(101)?.result?.outcome?.optionId === "yes" && answer(102)?.result?.outcome?.optionId === "no" && answer(103)?.error?.code === -32601 && !answer(103)?.result, [answer(101), answer(102), answer(103)]);
        check("  its streamed text, tool call (once, named from its tool_call's _meta, server prefix dropped) and result reach the page, then done with the session",
          JSON.stringify(first1.map((e) => e.kind)) === '["user","session","text","tool","tool_result","done"]' && first1[2].text === "Hello from devin" && first1[3].name === "project_info"
          && first1[4].ok === true && first1[4].text === "rev 3" && first1[5].session === "d1" && !first1[5].error, first1);
        writeFileSync(acpLog, "");
        const nb = events.length;
        await jget("/api/chat", { method: "POST", body: { review: false, message: "and again", cli: "devin" } });
        const done2 = await settled(nb), l2 = logged(), second = since(nb);
        check("  the next message loads the session: the replayed history is not shown, Code mode is not set again, the prompt is the bare message, and its reply ends done without an error",
          done2 && second.some((e) => e.kind === "text" && e.text === "Hello from devin") && second.at(-1)?.kind === "done" && !second.at(-1)?.error && l2.find((x) => x.method === "session/load")?.params?.sessionId === "d1" && !l2.some((x) => x.method === "session/new" || x.method === "session/set_mode")
          && l2.find((x) => x.method === "session/prompt")?.params?.prompt?.[0]?.text === "and again" && !second.some((e) => e.kind === "text" && /OLD REPLAY/.test(e.text)), { l2, second });
        writeFileSync(acpLog, ""); writeFileSync(noMode, "");
        await jget("/api/chat/reset", { method: "POST", body: {} });
        const nn = events.length;
        await jget("/api/chat", { method: "POST", body: { review: false, message: "no code mode", cli: "devin" } });
        const done3 = await settled(nn), third = since(nn), last = third.at(-1);
        check("  an agent that will not switch to Code mode is never prompted: the message ends with an error",
          done3 && last?.kind === "done" && /accept-edits/.test(last.error ?? "") && !logged().some((x) => x.method === "session/prompt"), { third, log: logged() });
      }
    } finally { process.env.PATH = PATH; }
  }
}

// ---------------------------------------------------------------- dashboard: `agentcut ui` on a folder of projects
console.log("dashboard");
{
  const { startDashboard } = await import("../src/ui.ts");
  const home = join(tmp, "projects");
  mkdirSync(home);
  api.create(join(home, "alpha"), { preset: "square" });
  ff("-f", "lavfi", "-i", "color=c=red:size=64x64", "-frames:v", "1", join(home, "alpha", "media", "red.png"));
  await applyLatest(join(home, "alpha"), [{ op: "add_clip", track: "main", src: join(home, "alpha", "media", "red.png"), duration: 2 }]);
  mkdirSync(join(home, "not-a-project"));
  api.create(join(home, "damaged"), { preset: "square" });
  const { revision: _, ...norev } = JSON.parse(readFileSync(join(home, "damaged", "project.json"), "utf8"));
  writeFileSync(join(home, "damaged", "project.json"), JSON.stringify(norev));
  const db = await startDashboard(home, { port: 0 }), at = { port: db.port };
  try {
    const list = await jget("/api/projects", at);
    const listed = list.j.ok ? list.j.projects : [], damaged = listed.find((p: any) => p.name === "damaged");
    check("the dashboard lists the project folders in it (not other folders), with size, length and revision", JSON.stringify(listed.filter((p: any) => p !== damaged).map((p: any) => [p.name, p.width, p.duration, p.revision])) === '[["alpha",1080,2,1]]', list.j);
    check("  a project.json with no valid revision is listed with the editor's bad_revision text, not a revision", damaged && damaged.revision === undefined && /no valid 'revision'/.test(damaged.error), damaged);
    const page = await raw("/", at);
    check("  its page is the editor's page marked as the dashboard", page.status === 200 && page.body.toString().includes('<div id="app" data-dashboard>'));
    const th = await raw("/api/projects/alpha/thumb", at);
    check("  a project's picture is a JPEG frame of it", th.status === 200 && th.type === "image/jpeg" && th.body[0] === 0xff, th.status);
    const made = await jget("/api/create", { ...at, method: "POST", body: { name: "beta", preset: "reels" } });
    check("create makes a project with that preset", made.j.ok && api.openProject(join(home, "beta")).load().settings.height === 1920, made.j);
    const codes = await Promise.all([{ name: "beta" }, { name: "../x" }, { name: ".hid" }, { name: 3 }].map(async (b) => (await jget("/api/create", { ...at, method: "POST", body: b })).j.error?.code));
    check("  an existing name is exists; a path, a dot name or no text is bad_value", JSON.stringify(codes) === '["exists","bad_value","bad_value","bad_value"]', codes);
    const dup = await jget("/api/duplicate", { ...at, method: "POST", body: { name: "alpha", as: "alpha2" } });
    const copy = api.openProject(join(home, "alpha2")).load();
    check("duplicate copies the timeline (renamed) and its media into a new project", dup.j.ok && copy.name === "alpha2" && copy.tracks[0].clips.length === 1 && existsSync(join(home, "alpha2", "media", "red.png")) && Object.values(copy.assets).every((a: any) => a.path === "media/red.png") /* a project-relative path is stored with / on every OS */
      && (await api.info(join(home, "alpha2"), "json")).errors === 0, copy);
    // media beside project.json (linked by a relative path, not under media/) is copied too; the history, previews and renders are not
    ff("-f", "lavfi", "-i", "color=c=blue:size=64x64", "-frames:v", "1", join(home, "alpha", "beside.png"));
    mkdirSync(join(home, "alpha", "renders"), { recursive: true }); writeFileSync(join(home, "alpha", "renders", "old.mp4"), "x");
    await applyLatest(join(home, "alpha"), [{ op: "add_clip", track: "overlay", src: join(home, "alpha", "beside.png"), at: 0, duration: 1 }]);
    // the person's own file may hold ".part-1-" in its name; only the name a write in flight makes is left out
    const named = join(home, "alpha", "media", "talk.part-1-final.png"), inFlight = join(home, "alpha", "media", `big.part-${process.pid}-0123456789ab.mp4`);
    cpSync(join(home, "alpha", "beside.png"), named); writeFileSync(inFlight, "half");
    const dup3 = await jget("/api/duplicate", { ...at, method: "POST", body: { name: "alpha", as: "alpha3" } }), c3 = api.openProject(join(home, "alpha3"));
    check("duplicate copies media beside the timeline, and starts with no renders and a fresh history", dup3.j.ok && existsSync(join(home, "alpha3", "beside.png")) && (await api.info(join(home, "alpha3"), "json")).errors === 0
      && !existsSync(join(home, "alpha3", "renders", "old.mp4")) && api.history(join(home, "alpha3")).undo.length === 0 && c3.load().name === "alpha3", { dup: dup3.j, hist: api.history(join(home, "alpha3")) });
    check("  it copies a file of the person's whose name looks a little like a temp, and not a write in flight", existsSync(join(home, "alpha3", "media", "talk.part-1-final.png")) && !existsSync(join(home, "alpha3", "media", basename(inFlight))), readdirSync(join(home, "alpha3", "media")));
    rmSync(inFlight);
    const o1 = await jget("/api/open", { ...at, method: "POST", body: { name: "alpha" } }), o2 = await jget("/api/open", { ...at, method: "POST", body: { name: "alpha" } });
    const ed = o1.j.ok && await jget("/api/state", { port: Number(new URL(o1.j.url).port) });
    check("open starts that project's editor once and answers its URL", o1.j.ok && o2.j.url === o1.j.url && ed && ed.j.project === realpathSync(join(home, "alpha")), { o1: o1.j, state: ed && Object.keys(ed.j) });
    const gone = await jget("/api/open", { ...at, method: "POST", body: { name: "nope" } }), host = await raw("/api/projects", { ...at, host: "evil.test" });
    check("  a name with no project is not_found; another host is refused", gone.j.error?.code === "not_found" && host.status === 403, [gone.j, host.status]);
    const dupBad = await jget("/api/duplicate", { ...at, method: "POST", body: { name: "damaged", as: "damaged-copy" } });
    check("  duplicating a damaged project fails cleanly and leaves no orphan folder", !dupBad.j.ok && dupBad.j.error?.code === "bad_revision" && !existsSync(join(home, "damaged-copy")), dupBad.j);
    if (process.platform !== "win32") {
      const extDir = join(tmp, "ext-target"); mkdirSync(extDir); writeFileSync(join(extDir, "secret.txt"), "secret");
      symlinkSync(join(home, "alpha"), join(home, "sym-proj"));
      const symOpen = await jget("/api/open", { ...at, method: "POST", body: { name: "sym-proj" } });
      check("  opening a symlinked project folder is refused as unsafe_path", symOpen.j.error?.code === "unsafe_path", symOpen.j);
      symlinkSync(join(extDir, "secret.txt"), join(home, "alpha", "media", "leak.txt"));
      const dupSym = await jget("/api/duplicate", { ...at, method: "POST", body: { name: "alpha", as: "alpha-sym" } });
      rmSync(join(home, "alpha", "media", "leak.txt"), { force: true });
      check("  duplicating a project containing a symlink refuses with unsafe_path and cleans up destination", dupSym.j.error?.code === "unsafe_path" && !existsSync(join(home, "alpha-sym")), dupSym.j);
    }
  } finally {
    db.server.closeAllConnections?.();
    await new Promise((ok) => db.server.close(ok));
  }
  check("a folder that does not exist is not_found", await startDashboard(join(tmp, "nowhere")).then(() => "started", (e) => e.code) === "not_found");
}

// ---------------------------------------------------------------- one editor closed while others are open: only what is its own stops
console.log("closing one of several editors");
{
  const { proxyBuilding } = await import("../src/proxy.ts");
  const { frameStore } = await import("../src/frame-store.ts");
  const bin = join(tmp, "close-bin"), holdBuild = join(tmp, "close-hold-build");
  fakeBin(bin, "ffmpeg", `${ARGS}if (args.includes("-enc_time_base")) for (let i = 0; i < 2400 && fs.existsSync(${JSON.stringify(holdBuild)}); i++) await new Promise((r) => setTimeout(r, 25));
${passThrough(realBin("ffmpeg"))}`);
  const proxies = join(tmp, "cache", "proxies"), built = () => (existsSync(proxies) ? readdirSync(proxies).filter((f) => f.endsWith(".mp4")).length : 0);
  const large = (name: string, hue: number) => { const f = join(media, name); ff("-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=30:duration=1,hue=h=${hue}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", f); return f; };
  const editorOn = async (name: string, src: string) => {
    const d = join(tmp, "proxy-" + name);
    api.create(d, { preset: "square" });
    await applyLatest(d, [{ op: "add_clip", track: "main", src, duration: 1 }]);
    return await startUi(d, { port: 0 });
  };
  const close = async (u: Awaited<ReturnType<typeof startUi>>) => { u.server.closeAllConnections?.(); await new Promise((ok) => u.server.close(ok)); };
  /** the build goes on while held; `act` closes an editor; true: it went on and made its file */
  const builds = async (owner: Awaited<ReturnType<typeof startUi>>, act: () => Promise<void>, expectStop = false) => {
    const before = built();
    writeFileSync(holdBuild, "");
    try {
      await raw("/api/frame?t=0.1&scale=0.25&light=1", { port: owner.port });
      let over = false;
      const done = proxyBuilding();
      done?.then(() => { over = true; });
      await act();
      await until(() => over, expectStop ? 15_000 : 1000);
      const stoppedEarly = over;
      rmSync(holdBuild, { force: true });
      await done;
      return { started: !!done, stoppedEarly, files: built() - before };
    } finally { rmSync(holdBuild, { force: true }); }
  };
  const was = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${was}`;
  const editors: Awaited<ReturnType<typeof startUi>>[] = [];
  const on = async (name: string, src: string) => { const u = await editorOn(name, src); editors.push(u); return u; };
  try {
    const one = large("one.mp4", 30), two = large("two.mp4", 90), shared = large("shared.mp4", 150);
    const a = await on("a", one), b = await on("b", two);
    const other = await builds(b, () => close(a));
    check("closing one editor leaves another project's proxy build running to its end", other.started && !other.stoppedEarly && other.files === 1, other);
    const c = await on("c", shared), d = await on("d", shared);
    const both = await builds(c, () => close(c));
    check("  and the build of a source another open project also uses", both.started && !both.stoppedEarly && both.files === 1, both);
    await close(d);
    const e = await on("e", large("own.mp4", 210));
    const own = await builds(e, () => close(e), true);
    check("  closing the editor that owns a build still stops it", own.started && own.stoppedEarly && own.files === 0, own);

    await api.closeFrameCache(); // no editor holds a cached frame: the close below is the one that would empty the store
    const f = await on("f", one);
    await on("g", one);
    frameStore.put("another editor's picture", 0, Buffer.alloc(16));
    await close(f);
    check("closing one editor leaves the process's decoded frames to the others", !!frameStore.get("another editor's picture", 0));
    const h = await on("h", one), twin = await startUi(h.project, { port: 0 });
    editors.push(twin);
    let pushed = "";
    const stop = new AbortController(), stream = await fetch(twin.url + "api/events", { signal: stop.signal });
    (async () => { const rd = stream.body!.getReader(); for (;;) { const { value, done } = await rd.read(); if (done) return; pushed += new TextDecoder().decode(value); } })().catch(() => {});
    await close(h);
    const marked = await applyLatest(twin.project, [{ op: "add_marker", t: 0.5, label: "after-the-other-closed" }]);
    check("  and another editor of the same project still pushes the edits made outside it", marked.ok && await until(() => pushed.includes("after-the-other-closed"), 10_000), pushed.slice(-200));
    stop.abort();
  } finally {
    rmSync(holdBuild, { force: true });
    for (const u of editors) if (u.server.listening) await close(u);
    process.env.PATH = was;
  }
}

// ---------------------------------------------------------------- an editor the dashboard opened stops once nobody uses it
console.log("idle editors");
{
  const { startDashboard } = await import("../src/ui.ts");
  const IDLE = 2000, home = join(tmp, "idle-projects"), bin = join(tmp, "idle-bin");
  const holdAll = join(tmp, "idle-hold"), holdChat = join(tmp, "idle-hold-chat"), reached = join(tmp, "idle-reached"), record = join(tmp, "idle-claude.json");
  const waitWhile = (f: string) => `for (let i = 0; i < 2400 && fs.existsSync(${JSON.stringify(f)}); i++) await new Promise((r) => setTimeout(r, 25));`;
  fakeBin(bin, "ffmpeg", `${ARGS}if (fs.existsSync(${JSON.stringify(holdAll)})) { fs.appendFileSync(${JSON.stringify(reached)}, "x"); ${waitWhile(holdAll)} }
${passThrough(realBin("ffmpeg"))}`);
  fakeBin(bin, "claude", `${ARGS}fs.readFileSync(0);
const config = JSON.parse(fs.readFileSync(after("--mcp-config"), "utf8"));
fs.writeFileSync(${JSON.stringify(record + ".part")}, JSON.stringify({ cwd: process.cwd(), token: config.mcpServers.agentcut.env.AGENTCUT_REVIEW_TOKEN }));
fs.renameSync(${JSON.stringify(record + ".part")}, ${JSON.stringify(record)});
${waitWhile(holdChat)}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "ok" }) + "\\n");`);
  const still = join(media, "p.jpg");
  mkdirSync(home);
  for (const name of ["alpha", "beta"]) {
    api.create(join(home, name), { preset: "square" });
    await applyLatest(join(home, name), [{ op: "add_clip", track: "main", src: still, duration: 2 }]);
  }
  /** is a server there? A connection that sends no request: asking must not count as use */
  const listening = (port: number) => new Promise<boolean>((ok) => { const s = connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); ok(true); }); s.once("error", () => ok(false)); });
  const stopped = (port: number, ms = IDLE + 15_000) => until(async () => !(await listening(port)), ms, 50);
  const was = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${was}`;
  const db = await startDashboard(home, { port: 0, editorIdleMs: IDLE }), plain = await startUi(join(home, "beta"), { port: 0 });
  const open = async (name = "alpha") => Number(new URL((await jget("/api/open", { port: db.port, method: "POST", body: { name } })).j.url).port);
  const post = (port: number, path: string, body: unknown) => jget(path, { port, method: "POST", body });
  const page = async (port: number) => {
    const ctl = new AbortController(), res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: ctl.signal });
    res.body!.getReader().read().catch(() => {});
    return () => ctl.abort();
  };
  try {
    { // two opens at once, one server; opening in time keeps it and starts the time over; after the stop, a new one
      const [a, b] = await Promise.all([open(), open()]);
      check("two opens at once give one server", a === b, [a, b]);
      await sleep(IDLE / 2);
      const again = await open(), t0 = performance.now();
      const gone = await stopped(a), after = performance.now() - t0;
      check("opening again in time gives the same address and starts the time over: it stops that long after", again === a && gone && after >= IDLE - 100, { a, again, gone, after });
      const next = await open(), st = await jget("/api/state", { port: next });
      check("  opening a stopped project starts a server that works", st.status === 200 && st.j.project === realpathSync(join(home, "alpha")) && await listening(next), { next, status: st.status });
      check("  and that one stops too", await stopped(next), next);
    }
    { // what goes with a stopped editor, and what stays
      const other = await open("beta"), leave = await page(other), port = await open();
      rmSync(record, { force: true });
      const sent = await post(port, "/api/chat", { review: false, message: "hi", cli: "claude" });
      await until(() => existsSync(record), 15_000);
      const folder = existsSync(record) ? dirname(JSON.parse(readFileSync(record, "utf8")).cwd) : "";
      const gone = await stopped(port);
      check("an editor with no page and no work stops: its port refuses and its chat folder is gone", sent.j.ok && gone && !!folder && await until(() => !existsSync(folder), 10_000), { sent: sent.j, gone, folder });
      const list = await jget("/api/projects", { port: db.port }), beta = await jget("/api/state", { port: other });
      check("  the dashboard and another project's open editor still answer", list.status === 200 && beta.status === 200 && beta.j.project === realpathSync(join(home, "beta")), [list.status, beta.status]);
      leave();
      await stopped(other);
    }
    /** `begin` starts some use of alpha's editor and answers how to end it: the editor outlives the time while it goes on, and stops that long after it ended */
    const held = async (name: string, begin: (port: number) => Promise<() => unknown>) => {
      const port = await open();
      let end: () => unknown = () => {};
      try {
        end = await begin(port);
        await sleep(IDLE * 1.75);
        const kept = await listening(port);
        await end();
        const t0 = performance.now(), gone = await stopped(port), after = performance.now() - t0;
        check(`${name} keeps the editor open past the time; it stops that long after it ended`, kept && gone && after >= IDLE - 100, { kept, gone, after });
      } finally { rmSync(holdAll, { force: true }); rmSync(holdChat, { force: true }); await end(); }
    };
    await held("a connected page", page);
    await held("a running job (an export)", async (port) => {
      writeFileSync(holdAll, "");
      const job = (await post(port, "/api/render", { draft: true })).j;
      return async () => {
        rmSync(holdAll, { force: true });
        await until(async () => !(await listening(port)) || (await jget("/api/jobs/" + job.id, { port })).j.status !== "running", 60_000, 200);
      };
    });
    await held("an upload in progress", async (port) => {
      const rq = request({ agent: false, port, path: "/api/upload?name=slow.jpg", method: "POST", headers: { "content-type": "application/octet-stream", "content-length": "10" } });
      const answered = new Promise((ok) => { rq.on("response", (r) => { r.resume(); r.on("end", ok); }); rq.on("error", ok); });
      rq.write(Buffer.alloc(5));
      return async () => { if (!rq.writableEnded) rq.end(Buffer.alloc(5)); await answered; };
    });
    await held("a request still worked on after its page left (a thumbnail)", async (port) => {
      const asset = Object.keys((await jget("/api/state", { port })).j.timeline.assets)[0];
      rmSync(reached, { force: true });
      writeFileSync(holdAll, "");
      const rq = request({ agent: false, port, path: "/api/thumb/" + asset });
      rq.on("error", () => {});
      rq.end();
      await until(() => existsSync(reached), 15_000);
      rq.destroy();
      return () => rmSync(holdAll, { force: true });
    });
    await held("a chat run with no page", async (port) => {
      rmSync(record, { force: true });
      writeFileSync(holdChat, "");
      await post(port, "/api/chat", { review: false, message: "hi", cli: "claude" });
      await until(() => existsSync(record), 15_000);
      return () => rmSync(holdChat, { force: true });
    });
    await held("a chat run with an edit waiting for review", async (port) => {
      rmSync(record, { force: true });
      writeFileSync(holdChat, "");
      await post(port, "/api/chat/review", { on: true });
      await post(port, "/api/chat", { review: true, message: "hi", cli: "claude" });
      await until(() => existsSync(record), 15_000);
      const token = JSON.parse(readFileSync(record, "utf8")).token, revision = (await jget("/api/state", { port })).j.revision;
      const answer = post(port, "/api/chat/proposal", { token, revision, author: "agent", ops: [{ op: "add_marker", t: 0.5, label: "x" }] }).catch((e) => ({ status: 0, j: String(e) }));
      let id: string | undefined;
      await until(async () => (id = (await jget("/api/chat", { port })).j.proposal?.id), 15_000);
      return async () => {
        if (id) { await post(port, "/api/chat/reject", { id }).catch(() => {}); id = undefined; await answer; }
        rmSync(holdChat, { force: true });
      };
    });
    check("an editor started on one project (`agentcut ui`) does not stop by itself", await listening(plain.port));
  } finally {
    rmSync(holdAll, { force: true }); rmSync(holdChat, { force: true });
    for (const s of [db.server, plain.server]) { s.closeAllConnections?.(); await new Promise((ok) => s.close(ok)); }
    process.env.PATH = was;
  }
}

// ---------------------------------------------------------------- page modules (src/ui): the ones with no DOM, checked under bun
console.log("page modules");
{
  const { num } = await import("../src/ui/time.ts");
  const { viewOf, clipOrder, resolveRef } = await import("../src/ui/view.ts");
  const { pts, packKf, kfAt, kfBase, kfTimes } = await import("../src/ui/keyframes.ts");
  const { dragEdit, dropEdit, fieldValue, libEdit, kfMoveBatch, clipPatch, regroupIds } = await import("../src/ui/edits.ts");
  const { errText, mbOf, frameScale, prepareText } = await import("../src/ui/text.ts");
  const clip = (id: string, o: Record<string, unknown> = {}) => ({ id, type: "color", start: 0, duration: 1, ...o });
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

  check("num reads seconds from numbers, ms, s and clock strings", num(1.5) === 1.5 && num("500ms") === 0.5 && num("2s") === 2 && num("1:02") === 62 && num("0:00:01.5") === 1.5, [num("500ms"), num("1:02")]);
  const { parseTime } = await import("../src/model.ts");
  const { parseKfs } = await import("../src/anim.ts");
  check("num shares the renderer's uppercase units and hour clock grammar", num("2.5S") === 2.5 && num("1:02:03") === 3723
    && ["2.5S", "1:02:03", ""].every((v) => num(v) === parseTime(v)));
  check("num returns NaN for garbage and non-time values without throwing", ["garbage", "a:b:c", null, undefined, {}, true].every((v) => Number.isNaN(num(v))));
  check("parseTime still rejects non-finite and invalid times with bad_time", [Infinity, NaN, "garbage"].every((v) => {
    try { parseTime(v); return false; } catch (e: any) { return e.code === "bad_time" && !!e.hint; }
  }));
  const objectKeys = [{ t: 1 }, { t: 1, v: null, value: 3 }];
  check("keyframe object defaults match parseKfs", pts(objectKeys)[0]?.[1] === 0 && pts(objectKeys)[1]?.[1] === 3
    && JSON.stringify(pts(objectKeys)) === JSON.stringify(parseKfs(objectKeys)));
  check("empty keyframes match parseKfs", pts(undefined).length === 0 && parseKfs([]).length === 0);

  // render.ts subT: a nested time u plays at s + (u - in) / speed, level by level; the view is off + k * u
  const inner = clip("ci", { type: "compound", start: 0, in: 1, speed: 2, duration: 1.5, tracks: [{ id: "n", clips: [clip("x1")] }] });
  const outer = clip("co", { type: "compound", start: 1, in: 0.25, speed: 0.5, duration: 3, tracks: [{ id: "m", clips: [inner] }] });
  const tops: any[] = [{ id: "main", clips: [outer] }];
  const two = viewOf(tops, ["co", "ci"]);
  const place = (u: number) => 1 + ((0 + (u - 1) / 2) - 0.25) / 0.5;
  check("viewOf: two opened compounds place a nested time where render plays it, and bound the visible window", two.view.nested && two.path.length === 2
    && [0, 1, 3].every((u) => near(two.view.off + two.view.k * u, place(u))) && near(two.view.lo, 1) && near(two.view.hi, 3.5), two.view);
  check("viewOf: a path that no longer leads to compounds is cut at the first level that does not", JSON.stringify(viewOf(tops, ["co", "gone"]).path) === '["co"]'
    && viewOf(tops, ["nope"]).path.length === 0 && !viewOf(tops, ["nope"]).view.nested && viewOf(tops, []).view.tracks === tops);

  const lanes: any[] = [{ id: "a", clips: [clip("a0", { start: 2 }), clip("a1")] }, { id: "b", clips: [clip("b0")] }];
  const order = clipOrder({ tracks: lanes, off: 0, k: 1, lo: -Infinity, hi: Infinity, nested: false }).map((c) => c.id);
  check("clipOrder is time order with ties in lane order (top lane first); resolveRef takes ids, track#i and track#-i", JSON.stringify(order) === '["b0","a1","a0"]'
    && resolveRef(lanes, "a#-1") === "a1" && resolveRef(lanes, "a#0") === "a0" && resolveRef(lanes, "a#5") === null && resolveRef(lanes, "zz#0") === null && resolveRef(lanes, "plain") === "plain", order);

  const ks = pts([{ t: "500ms", v: 2, ease: "ease_out" }, [0, 1]]);
  const { edgeZone } = await import("../src/ui/view.ts");
  check("a press on a clip box: the 8 px at each edge trim, narrowed to a quarter of a short box, the rest moves; a border widens each zone by itself (the handle is drawn inside it)",
    edgeZone(101, 100, 100) === "l" && edgeZone(199, 100, 100) === "r" && edgeZone(150, 100, 100) === "move" && edgeZone(100.5, 100, 10) === "l" && edgeZone(105, 100, 10) === "move" && edgeZone(108, 100, 10) === "r"
    && edgeZone(191, 100, 100, 2) === "r" && edgeZone(189.5, 100, 100, 2) === "move" && edgeZone(190, 100, 100, 2) === "r" && edgeZone(109, 100, 100, 2) === "l"
    && edgeZone(109.4, 100, 30, 2) === "l" && edgeZone(120.6, 100, 30, 2) === "r"
    && edgeZone(104, 100, 22, 2, 10) === "l" && edgeZone(107, 100, 22, 2, 10) === "move" && edgeZone(118, 100, 22, 2, 10) === "r");
  const { tickStep, clock } = await import("../src/ui/view.ts");
  check("the viewer's timecode is mm:ss:ff with whole frames at 29.97 fps too (frame 30 is 00:01:00)", clock(30 / 29.97, 29.97) === "00:01:00" && clock(61.5, 30) === "01:01:15", [clock(30 / 29.97, 29.97), clock(61.5, 30)]);
  check("ruler ticks stay readable when zoomed out to fit a long timeline (1 px per second: a tick a minute)", tickStep(1) === 60 && tickStep(3) === 30 && tickStep(10) === 10 && tickStep(200) === 0.5);
  const { kfValue } = await import("../src/anim.ts");
  check("keyframes: pts sorts both key forms, packKf drops linear easing and clears an empty list, kfAt reads the curve as the renderer does (ease_out, hold), kfBase defaults and reads a % position",
    JSON.stringify(packKf(ks)) === '[[0,1],[0.5,2,"ease_out"]]' && packKf([]) === null && kfAt(ks, 0.25) === +kfValue([[0, 1], [0.5, 2, "ease_out"]], 0.25).toFixed(4) && kfAt(ks, 0.25) === 1.875
    && kfAt(pts([[0, 1], [2, 0, "hold"]]), 1) === 1 && kfAt(ks, 9) === 2 && kfAt(ks, -1) === 1
    && kfBase(clip("c"), "x", { width: 1080, height: 1920 }) === 540 && kfBase(clip("c", { x: "25%" }), "x", { width: 1080, height: 1920 }) === 270 && kfBase(clip("c", { x: "%" }), "x", { width: 1080, height: 1920 }) === 540 && kfBase(clip("c", { x: "120px" }), "x", { width: 1080, height: 1920 }) === 120 && kfBase(clip("c", { y: "300" }), "y", { width: 1080, height: 1920 }) === 300 && kfBase(clip("c", { opacity: 0.3 }), "opacity", { width: 1, height: 1 }) === 0.3
    && JSON.stringify(kfTimes(clip("c", { keyframes: { x: [[0, 1], [1, 2]], y: [[1, 5], [2, 6]] } }))) === "[0,1,2]", JSON.stringify(packKf(ks)));

  const trk = (id: string, magnetic: boolean, clips: any[]): any => ({ id, magnetic, clips });
  const from = trk("v", false, [clip("m", { start: 5, duration: 2 })]);
  const mag = trk("mag", true, [clip("p", { start: 0, duration: 2 }), clip("q", { start: 2, duration: 2 })]);
  const loose = trk("free", false, []);
  const all = [from, mag, loose];
  const m = from.clips[0];
  check("dragEdit: trimming the head sends trim_start, the tail a duration that stays at least 0.04 s",
    JSON.stringify(dragEdit("l", m, from, all, "v", 0.5, 5, 2)) === '{"ops":[{"op":"trim_clip","id":"m","trim_start":0.5}],"label":"trim_clip m"}'
    && dragEdit("r", m, from, all, "v", 0.5, 5, 2).ops[0].duration === 2.5 && dragEdit("r", m, from, all, "v", -9, 5, 2).ops[0].duration === 0.04);
  check("dragEdit: a move to a free lane sets the track and a start that is never negative; to a magnetic lane it sets the index by clip midpoints",
    JSON.stringify(dragEdit("move", m, from, all, "free", -9, 5, 2).ops) === '[{"op":"move_clip","id":"m","track":"free","at":0}]'
    && JSON.stringify(dragEdit("move", m, from, all, "mag", -3.5, 5, 2).ops) === '[{"op":"move_clip","id":"m","track":"mag","index":1}]'
    && JSON.stringify(dragEdit("move", m, from, all, "v", 0.25, 5, 2).ops) === '[{"op":"move_clip","id":"m","at":5.25}]');
  const att = clip("t", { attach_to: "m", offset: "0.5s" });
  check("dragEdit: a connected clip moves by changing its offset, after the track change when the lane differs",
    JSON.stringify(dragEdit("move", att, from, all, "free", 0.25, 0, 1)) === '{"ops":[{"op":"move_clip","id":"t","track":"free"},{"op":"update_clip","id":"t","set":{"offset":0.75}}],"label":"move t"}'
    && JSON.stringify(dragEdit("move", att, from, all, "v", -0.25, 0, 1).ops) === '[{"op":"update_clip","id":"t","set":{"offset":0.25}}]');

  const a1 = { asset: "a1" };
  check("dropEdit: a clip dropped on a free lane starts at the drop time (never below 0); on a magnetic lane it goes before the first clip whose middle is later",
    JSON.stringify(dropEdit(loose, a1, 2.34567)) === '{"op":"add_clip","track":"free","asset":"a1","at":2.346}' && dropEdit(loose, a1, -1).at === 0
    && dropEdit(mag, a1, 0.9).index === 0 && dropEdit(mag, a1, 1.1).index === 1 && dropEdit(mag, a1, 9).index === 2);
  const lib = (kind: import("../src/library-kinds.ts").LibraryKind, name: string, c: Record<string, unknown> | null) => JSON.stringify(libEdit(kind, name, c as any));
  check("libEdit: an effect goes on the clip or the whole video; a look only on a picture; a transition into any clip; a preset only on its own clip type",
    lib("effect", "vhs", null) === '{"op":"add_effect","type":"vhs"}' && lib("effect", "vhs", clip("c")) === '{"op":"add_effect","id":"c","type":"vhs"}'
    && lib("look", "warm", clip("v", { type: "video" })) === '{"op":"update_clip","id":"v","set":{"color":{"look":"warm"}}}' && lib("look", "warm", clip("c")) === "null" && lib("look", "warm", null) === "null"
    && lib("transition", "zoom", clip("c")) === '{"op":"add_transition","to":"c","type":"zoom"}'
    && lib("text", "neon", clip("t", { type: "text" })) === '{"op":"update_clip","id":"t","set":{"preset":"neon"}}' && lib("text", "neon", clip("k", { type: "captions" })) === "null"
    && lib("caption", "pill", clip("k", { type: "captions" })) === '{"op":"update_clip","id":"k","set":{"preset":"pill"}}');
  const tc = clip("tv", { type: "video", start: 10, in: 1, speed: 2, duration: 2 }); // plays media 1..5
  const tw = (await import("../src/takes.ts")).clipWords(tc, [{ text: "a", start: 0.2, end: 0.8 }, { text: "b", start: 1.6, end: 2.4 }, { text: "c", start: 4.6, end: 5.4 }]);
  check("clipWords: media times through in and speed onto the timeline; a word the clip does not play is off",
    !tw[0].on && tw[1].on && near(tw[1].t0, 10.3) && near(tw[1].t1, 10.7) && tw[2].on && near(tw[2].t1, 12.2), tw);
  const thrown = (f: () => unknown) => { try { f(); return null; } catch (e: any) { return e.code; } };
  check("fieldValue: empty removes the field, numbers and booleans where the field takes them, text where it takes strings, else bad_value",
    fieldValue(["number"], " ") === null && fieldValue(["number", "string"], "2.5") === 2.5 && fieldValue(["number", "string"], "50%") === "50%" && fieldValue(["boolean", "number"], "true") === true
    && fieldValue(["string"], "12") === "12" && thrown(() => fieldValue(["number"], "abc")) === "bad_value" && thrown(() => fieldValue(["boolean"], "yes")) === "bad_value");
  const kc = clip("k", { duration: 3, keyframes: { opacity: [[0, 1], [1, 0.5]], scale: [[0.5, 1]] } });
  check("kfMoveBatch: moves the points at the dragged time on every prop that has one, clamped to the clip",
    JSON.stringify(kfMoveBatch(kc, 1, 0.5)) === '[{"op":"set_keyframes","id":"k","prop":"opacity","keyframes":[[0,1],[1.5,0.5]]}]'
    && (kfMoveBatch(kc, 1, 10)[0].keyframes as number[][])[1][0] === 3);

  const was = { id: "a", text: "x", color: { exposure: 0.2, contrast: 0.1 }, keyframes: { opacity: [[0, 1]] } };
  const p1 = clipPatch(was, { id: "a", text: "y", color: { exposure: 0.2 }, keyframes: { opacity: [[0, 1]] } });
  const p2 = clipPatch(was, { id: "a", text: "x", keyframes: { scale: [[0, 1]] } });
  check("clipPatch: a key removed inside a nested field is sent as null, a removed field as null, keyframes replace whole, no change is zero keys",
    JSON.stringify(p1) === '{"set":{"text":"y","color":{"exposure":0.2,"contrast":null}},"n":2}'
    && JSON.stringify(p2) === '{"set":{"keyframes":{"scale":[[0,1]]},"color":null},"n":2}' && clipPatch(was, JSON.parse(JSON.stringify(was))).n === 0, [p1, p2]);

  const gt: any[] = [{ id: "q", clips: [clip("g1", { group: { id: "ga" } }), clip("g2", { group: { id: "ga" } }), clip("g3", { group: { id: "gb" } }), clip("g4", { group: { id: "g1" } }),
    clip("cm", { type: "compound", tracks: [{ id: "i", clips: [clip("gb")] }] })] }];
  check("regroupIds: one id per stamped group, none when a clip, nested ones included, already has that id", JSON.stringify(regroupIds(gt)) === '["ga"]', regroupIds(gt));

  check("errText shows [code] message, the hint and one line per issue; mbOf keeps two decimals under 1 MB; frameScale steps in quarters from 0.25 to 1",
    errText({ code: "conflict", message: "stale", hint: "reload", issues: [{ path: "a.b", message: "bad", hint: "h" }] }) === "[conflict] stale\nhint: reload\n- a.b: bad (h)" && errText("plain") === "plain"
    && mbOf(500000, 500000) === "0.50" && mbOf(176e6, 176e6) === "176" && frameScale(640, 360, 1080, 1080, 1) === 0.5 && frameScale(9999, 9999, 100, 100, 2) === 1 && frameScale(10, 10, 1000, 1000, 1) === 0.25
    && prepareText({ id: "j", status: "running", progress: 0.456 }) === "Preparing 46%" && prepareText({ id: "j", status: "running", progress: 0, download: { model: "m", bytes: 5e6, total_bytes: 10e6 } }) === "Downloading m 5/10 MB");
}

// ---------------------------------------------------------------- the page bundle's assembly (scripts/build-ui.ts)
console.log("page assembly");
{
  const { assemble, pageModule } = await import("../scripts/build-ui.ts");
  const shell = '<link rel="stylesheet" href="{{STYLE}}"><script defer src="{{SCRIPT}}"></script>';
  check("assemble names each asset once, by its URL", assemble(shell, "app.a.css", "app.b.js") === '<link rel="stylesheet" href="/assets/app.a.css"><script defer src="/assets/app.b.js"></script>');
  const text = "a`b${c}</script><!--\n\\n   end\n";
  const gen = join(tmp, "page-gen-probe.ts");
  const sources = { files: ["src/ui/main.tsx"], hash: "h" };
  writeFileSync(gen, pageModule({ html: text, assets: { "app.x.js": text }, sources }));
  const mod = await import(gen);
  check("pageModule: the generated module exports the page, its assets and its sources exactly, backticks, ${, </script> and line breaks included", mod.PAGE === text && mod.ASSETS["app.x.js"] === text && JSON.stringify(mod.SOURCES) === JSON.stringify(sources));
}

// ---------------------------------------------------------------- the browser suite has no skip
console.log("browser gate");
{
  const missing = join(tmp, "no-such-chrome");
  const r = spawnSync(process.execPath, ["--no-install", resolve(import.meta.dir, "ui-browser.ts")], { env: { ...process.env, CHROME: missing }, encoding: "utf8", timeout: 30000 });
  check("ui-browser fails, and names the path, when the Chrome it is given does not exist (it does not skip)", r.status === 1 && (r.stdout + r.stderr).includes(missing), { status: r.status, out: (r.stdout + r.stderr).slice(0, 300) });
}

// ---------------------------------------------------------------- every Chrome launch of the suite is contained (none of these rows starts Chrome)
console.log("chrome containment");
{
  // (the profile and the launch are checked on this host's sandbox-exec and installed Chrome in ui-browser.ts, next to the launch)
  check("without sandbox-exec, or off macOS, there is no containment (the suite fails; there is no uncontained path)",
    containmentProblem("linux") === "no Chrome containment on linux" && /is missing/.test(containmentProblem("darwin", join(tmp, "no-sandbox-exec")) ?? "") && containmentProblem("darwin", process.execPath) === null);
  const noSandbox = "--no-" + "sandbox"; // written apart so this file does not name the flag the row looks for
  const own = readdirSync(resolve(import.meta.dir)).filter((f) => f.endsWith(".ts") && f !== "chrome.ts").map((f) => [f, readFileSync(resolve(import.meta.dir, f), "utf8")] as const);
  const flagged = own.filter(([, s]) => s.includes(noSandbox)).map(([f]) => f), direct = own.filter(([, s]) => spawnsChromeDirectly(s)).map(([f]) => f);
  check("Chrome's own sandbox is switched off only in tests/chrome.ts, next to the profile: no other test file names the flag", flagged.length === 0, flagged);
  check("no test file but tests/chrome.ts starts Chrome (the detector flags a direct spawn, and none of the files has one)",
    spawnsChromeDirectly("const c = spawn(" + "CHROME, []);") && direct.length === 0, direct);
}

ctl.abort();
{
  const vfr = join(media, "vfr.mp4");
  ff("-f", "lavfi", "-i", "color=blue:s=64x64:r=10:d=0.5", "-vf",
    "drawbox=color=red:t=fill:enable='gte(n,4)',setpts='if(gte(N,3),PTS+5,PTS)'", "-fps_mode", "vfr", "-pix_fmt", "yuv420p", vfr);
  await applyLatest(dir, [{ op: "import_media", id: "vfr", path: vfr }]);
  const late = await raw("/api/thumb/vfr?t=0.89");
  const pixel = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: late.body }).stdout;
  check("a late VFR thumbnail seeks to the final red frame rather than the earlier blue frame", late.status === 200 && pixel[0] > 200 && pixel[2] < 30, [...pixel]);
}
{
  const logo = join(media, "logo.png");
  ff("-f", "lavfi", "-i", "color=c=black@0.0:s=320x240,format=rgba,drawbox=x=120:y=80:w=80:h=80:color=white:t=fill:replace=1", "-frames:v", "1", logo);
  await applyLatest(dir, [{ op: "import_media", id: "logo", path: logo }]);
  const thumb = await raw("/api/thumb/logo");
  const mask = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { input: thumb.body }).stdout;
  check("alpha thumbnails preserve transparent corners and the opaque logo", thumb.status === 200 && thumb.type === "image/png" &&
    mask.length === 160 * 120 && mask[0] === 0 && mask[60 * 160 + 80] === 255, [thumb.status, thumb.type, mask.length]);
  // the same logo as a palette PNG (what a PNG optimiser writes: its transparency is a tRNS chunk) and as a VP9 webm with alpha
  const logo8 = join(media, "logo8.png"), logoWebm = join(media, "logo.webm");
  ff("-i", logo, "-vf", "split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128", "-pix_fmt", "pal8", logo8);
  ff("-loop", "1", "-i", logo, "-t", "1", "-r", "10", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", logoWebm);
  await applyLatest(dir, [{ op: "import_media", id: "logo8", path: logo8 }, { op: "import_media", id: "logowebm", path: logoWebm }]);
  for (const [id, what] of [["logo8", "a palette PNG"], ["logowebm", "a VP9 webm with alpha"]]) {
    const r = await raw(`/api/thumb/${id}?t=0.5`);
    const m = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "format=rgba,alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { input: r.body }).stdout;
    check(`  and so do those of ${what}`, r.status === 200 && r.type === "image/png" && m.length === 160 * 120 && m[0] < 16 && m[60 * 160 + 80] > 240, [r.status, r.type, m.length, m[0], m[60 * 160 + 80]]);
  }
}
{ // a portrait (9:16) video: the thumbnail fits a 160 px box, it is not 160 px wide and 284 px tall
  const tall = join(media, "tall.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=1", "-pix_fmt", "yuv420p", tall);
  await applyLatest(dir, [{ op: "import_media", id: "tall", path: tall }]);
  const r = await raw("/api/thumb/tall?t=0.5");
  const size = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "-i", "pipe:0"], { input: r.body, encoding: "utf8" }).stdout.trim();
  check("a portrait video's thumbnail fits in 160x160", r.status === 200 && size === "90,160", [r.status, size]);
}
ui.server.closeAllConnections?.();
await new Promise((ok) => ui.server.close(ok));
await api.closeFrameCache(dir);
check("closing the UI server drops its frame Renderer cache", api.frameCacheSize(dir) === 0, api.frameCacheSize(dir));
{ // closing a UI server with a running background render aborts that job cleanly
  const { startUi } = await import("../src/ui.ts");
  const slowDir = join(tmp, "close-aborts-job");
  api.create(slowDir, { preset: "youtube" });
  await applyLatest(slowDir, [{ op: "add_clip", track: "main", type: "color", color: "#224466", duration: 30 }]);
  const u = await startUi(slowDir, { port: 0 });
  const started: any = await fetch(`http://127.0.0.1:${u.port}/api/render`, {
    method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${u.port}` },
    body: JSON.stringify({ format: ".mp4", quality: "high" }),
  }).then((r) => r.json());
  u.server.closeAllConnections?.();
  await new Promise((ok) => u.server.close(ok));
  await sleep(400);
  const filesLeft = existsSync(join(slowDir, "renders")) ? readdirSync(join(slowDir, "renders")) : [];
  check("closing the UI server aborts a running background render and leaves no finished output", started.ok && started.status === "running" && filesLeft.length === 0, { started, filesLeft });
}
{ // a Play's file name is the content the range sees, not the revision: an edit the range cannot show keeps it, anything that could change a frame or a sample gives another
  const { playNamer } = await import("../src/preview-names.ts");
  const dirN = join(tmp, "play-names");
  ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=12", "-f", "lavfi", "-i", "sine=frequency=330:duration=12", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(media, "names.mp4"));
  api.create(dirN, { width: 320, height: 180, fps: 30 });
  await applyLatest(dirN, [
    { op: "add_clip", track: "main", src: join(media, "names.mp4"), id: "v1", duration: 12 },
    { op: "add_clip", track: "text", id: "far", text: "far", at: 9, duration: 2 },
    { op: "add_clip", track: "text", id: "near", text: "near", at: 1, duration: 2 },
    { op: "add_clip", track: "text", id: "anchor", text: "anchor", at: 10, duration: 1 },
    { op: "add_clip", track: "text", id: "follow", text: "follow", at: 3, duration: 1, match_duration: "anchor" },
    { op: "add_clip", track: "text", id: "edge", text: "edge", at: 6, duration: 1 },
  ]);
  const P = api.openProject(dirN), nameOf = (first: number, last: number) => playNamer(P, P.load())(first, last, true);
  const R = [60, 150]; // 2 s .. 5 s: "near" ends inside it, "follow" is inside it, "far" is 4 s after it, "edge" starts 1 s after it
  const before = nameOf(R[0], R[1]);
  const edit = async (ops: any[]) => { await applyLatest(dirN, ops); return nameOf(R[0], R[1]); };
  check("a Play of the saved revision names the same file again", nameOf(R[0], R[1]) === before);
  check("another range is another name", nameOf(R[0], R[1] + 1) !== before);
  check("changing a title the range cannot show keeps the name (far after it)", (await edit([{ op: "update_clip", id: "far", set: { text: "far 2" } }])) === before);
  check("moving it, still outside the range, keeps the name", (await edit([{ op: "update_clip", id: "far", set: { start: 9.5 } }])) === before);
  check("adding a marker is another name (conservative: every setting but the text outside the range counts)", (await edit([{ op: "add_marker", t: 1 }])) !== before);
  const afterMarker = nameOf(R[0], R[1]);
  check("a title that starts at the range's end is not outside it (an edge is another name)", (await edit([{ op: "update_clip", id: "edge", set: { start: 5, text: "edge 2" } }])) !== afterMarker);
  const withEdge = nameOf(R[0], R[1]);
  check("a title that ends inside the range is another name", (await edit([{ op: "update_clip", id: "near", set: { text: "near 2" } }])) !== withEdge);
  const nearEdited = nameOf(R[0], R[1]);
  check("a title another follows (match_duration target) is another name when it is edited, though it is outside the range", (await edit([{ op: "update_clip", id: "anchor", set: { text: "anchor 2" } }])) !== nearEdited);
  const anchorEdited = nameOf(R[0], R[1]);
  { // an implicit transition partner (pair.ts playsFrom: nothing names it) is part of the name though it is outside the range: trimming it away changes what the range draws
    const dirT = join(tmp, "play-names-partner");
    api.create(dirT, { width: 320, height: 180, fps: 30 });
    await applyLatest(dirT, [
      { op: "add_clip", track: "main", src: join(media, "names.mp4"), id: "bg", duration: 6 },
      { op: "add_clip", track: "text", id: "behind", text: "behind", at: 0, duration: 2.1 },
      { op: "add_clip", track: "text", id: "pa", text: "AAAA", at: 1, duration: 1.1 },
      { op: "add_clip", track: "text", id: "pb", text: "BBBB", at: 2, duration: 3, transition: { type: "crossfade", duration: 1 } },
    ]);
    const PT = api.openProject(dirT), nm = () => playNamer(PT, PT.load())(69, 90, true), was = nm();
    await applyLatest(dirT, [{ op: "update_clip", id: "behind", set: { text: "not the partner" } }]);
    check("editing an overlapping title outside the range keeps the name when it is not the partner", nm() === was);
    await applyLatest(dirT, [{ op: "trim_clip", id: "pa", trim_end: 0.2 }]);
    const switched = nm();
    check("a different partner invalidates that range", switched !== was);
    await applyLatest(dirT, [{ op: "trim_clip", id: "behind", trim_end: 0.2 }]);
    check("a title a transitioning title overlaps (its implicit partner), trimmed out of the way, is another name though it is outside the range", nm() !== switched);
  }
  check("a title that pulls the timeline's end out is another name (the duration is part of it)", (await edit([{ op: "update_clip", id: "far", set: { start: 14 } }])) !== anchorEdited);
  const moved = nameOf(R[0], R[1]);
  check("the picture's own change is another name (trim)", (await edit([{ op: "trim_clip", id: "v1", trim_start: 0.5 }])) !== moved);
  const trimmed = nameOf(R[0], R[1]);
  check("sound is part of it (volume)", (await edit([{ op: "update_clip", id: "v1", set: { volume: 0.5 } }])) !== trimmed);
  await undoLatest(dirN, 1);
  check("undo to the content a file was made for names that file again", nameOf(R[0], R[1]) === trimmed);
  const stampBefore = nameOf(R[0], R[1]);
  const mp4 = join(media, "names.mp4"), alt = join(media, "names-alt.mp4");
  ff("-f", "lavfi", "-i", "smptebars=size=320x180:rate=30:duration=12", "-f", "lavfi", "-i", "sine=frequency=330:duration=12", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", alt);
  copyFileSync(alt, mp4);
  check("a source replaced in place is another name, with no edit", nameOf(R[0], R[1]) !== stampBefore);
  // the file a hit serves is the file a cold render makes: the same pictures and the same sound
  const a = join(tmp, "play-a.mp4"), b = join(tmp, "play-b.mp4"), md5 = (f: string, m: string) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-map", m, "-f", m === "0:v" ? "framemd5" : "md5", "-"], { encoding: "utf8" }).stdout.split("\n").filter((l) => !l.startsWith("#")).join("\n");
  await api.render(dirN, { out: a, start: 2, end: 5, draft: true, workers: 1, scale: 0.25, preview: true });
  await applyLatest(dirN, [{ op: "update_clip", id: "far", set: { text: "far 3" } }]);
  await api.render(dirN, { out: b, start: 2, end: 5, draft: true, workers: 1, scale: 0.25, preview: true });
  check("a render after the edit the name ignores has the same pictures and sound as the one served for it", md5(a, "0:v") === md5(b, "0:v") && md5(a, "0:a") === md5(b, "0:a") && md5(a, "0:a").length > 10);
}
{ // the UI names a Play from the saved timeline it read and renders that same one (api.render timeline): a commit between the read and the render cannot put another revision's picture under that name
  const dirR = join(tmp, "play-snapshot");
  api.create(dirR, { width: 320, height: 180, fps: 30 });
  await applyLatest(dirR, [{ op: "add_clip", track: "main", src: join(media, "names.mp4"), id: "v", duration: 3 }, { op: "add_clip", track: "text", id: "t", text: "BEFORE", at: 0, duration: 3, font_size: 120 }]);
  const PR = api.openProject(dirR), snap = structuredClone(PR.load());
  const vmd5 = (f: string) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-map", "0:v", "-f", "framemd5", "-"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(",")[5]).join();
  const o = (n: string) => join(tmp, "snap-" + n + ".mp4"), opts = { start: 0, end: 1, draft: true, workers: 1, scale: 0.25, preview: true };
  await api.render(dirR, { ...opts, out: o("old") });
  await applyLatest(dirR, [{ op: "update_clip", id: "t", set: { text: "AFTER", color: "#ff0000" } }]); // the commit lands after the name was made
  await api.render(dirR, { ...opts, out: o("snap"), timeline: snap });
  await api.render(dirR, { ...opts, out: o("new") });
  check("a Play rendered from the snapshot its name was made from draws that revision (not the one committed since); the saved one draws another picture", vmd5(o("snap")) === vmd5(o("old")) && vmd5(o("new")) !== vmd5(o("old")));
  await undoLatest(dirR, 1);
  await api.render(dirR, { ...opts, out: o("undo") });
  check("  after an undo the saved revision draws what the snapshot drew (the name of that content is the old file's)", vmd5(o("undo")) === vmd5(o("old")));
}
// ---------------------------------------------------------------- each project owns its interactive Renderers
console.log("frame Renderer ownership");
{
  const { renderCachedFrame, closeFrameCache, frameCacheSize } = await import("../src/frame-cache.ts");
  const tl: any = { revision: 1, settings: { fps: 30, duration: 4 }, tracks: [], assets: {} };
  const log: string[] = [];
  const project = (name: string) => {
    const p: any = { root: join(tmp, "own-" + name), load: () => tl, requireValid: () => {}, absolutized: (x: any) => x };
    const renderMod: any = async () => ({ encodeStill: (b: Buffer) => b,
      Renderer: class { layers = []; what: string; constructor(_: unknown, scale: number, _s: boolean, light: boolean) { this.what = `${name} ${light ? "light" : "exact"} ${scale}`; log.push("made " + this.what); }
        async close() { log.push("closed " + this.what); } async frame() { return Buffer.from("x"); } } });
    const ask = (scale: number, light = false) => renderCachedFrame({ p, tl, scale, light, t: 0.5, guides: false, format: "jpeg", drawable: (_: any, x: any) => x, renderMod });
    return { ask, root: p.root as string };
  };
  const a = project("a"), others = ["b", "c", "d"].map(project);
  const changes = async (act: () => Promise<unknown>) => { log.length = 0; await act(); await sleep(0); return [...log]; };
  await a.ask(0.5);
  await changes(async () => { for (const o of others) { await o.ask(0.5); await o.ask(0.25, true); } });
  const kept = await changes(() => a.ask(0.5));
  check("an open editor's exact Renderer stays while other projects draw", kept.length === 0, kept);
  const drag = await changes(async () => { for (let i = 0; i < 6; i++) await a.ask(i % 2 ? 0.5 : 0.25, true); await a.ask(0.5); });
  check("a drag switching between two light scales closes nothing and builds each once", drag.join() === "made a light 0.25,made a light 0.5", drag);
  const third = await changes(async () => { await a.ask(0.4, true); await a.ask(0.5); });
  check("  live Renderers are bounded per project: a third light scale replaces the least used light one, never the exact one",
    third.join() === "made a light 0.4,closed a light 0.25" && frameCacheSize(a.root) === 3, { third, size: frameCacheSize(a.root) });
  const resized = await changes(() => a.ask(0.75));
  check("  one exact Renderer: a new viewer scale replaces it", resized.join() === "made a exact 0.75,closed a exact 0.5", resized);
  const closed = await changes(() => closeFrameCache(a.root));
  check("  closing a project closes only its own", closed.length === 3 && closed.every((x) => x.startsWith("closed a ")) && others.every((o) => frameCacheSize(o.root) === 2), closed);
  await closeFrameCache();
}

// ---------------------------------------------------------------- a cancelled frame stops its decoder read
console.log("cancelled decoder reads");
{
  /** the listeners a signal holds now (added less removed) */
  const counted = (signal: AbortSignal) => {
    const on = new Set<unknown>(), add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type: string, f: any, o?: any) => { on.add(f); add(type, f, o); };
    signal.removeEventListener = (type: string, f: any, o?: any) => { on.delete(f); remove(type, f, o); };
    return on;
  };
  const bin = join(tmp, "cancel-bin"), hold = join(tmp, "cancel-hold"), reached = join(tmp, "cancel-reached");
  fakeBin(bin, "ffmpeg", `${ARGS}if (args.includes("-vf") && fs.existsSync(${JSON.stringify(hold)})) { fs.appendFileSync(${JSON.stringify(reached)}, "x"); for (let i = 0; i < 2400 && fs.existsSync(${JSON.stringify(hold)}); i++) await new Promise((r) => setTimeout(r, 25)); }
${passThrough(realBin("ffmpeg"))}`);
  const src = join(media, "a.mp4"), pic = join(media, "p.jpg");
  const cases: [string, any[]][] = [
    ["plain video", [{ op: "add_clip", track: "main", src, duration: 3 }]],
    ["compound", [{ op: "add_clip", track: "main", src, duration: 3 }, { op: "make_compound", ids: ["vid1"] }]],
    ["freeze frame", [{ op: "add_clip", track: "main", src, duration: 3 }, { op: "freeze_frame", id: "vid1", at: 1.5, duration: 1.5 }]],
    ["several live layers", [{ op: "add_clip", track: "main", src, duration: 3 }, { op: "add_clip", track: "overlay", src, at: 0, duration: 3, size: ["40%", "40%"], position: "top_left" },
      { op: "add_clip", track: "overlay", src: pic, at: 1.5, duration: 1.5, size: ["30%", "30%"], position: "bottom_right" }]],
  ];
  const was = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${was}`;
  try {
    for (const [name, ops] of cases) {
      const d = join(tmp, "cancel-" + name.replaceAll(" ", "-"));
      api.create(d, { preset: "square" });
      await applyLatest(d, ops);
      const get = (t: number, signal?: AbortSignal) => api.frameImage(d, t, { scale: 0.25, format: "png", reuse: true, signal });
      await get(0.2);
      rmSync(reached, { force: true });
      writeFileSync(hold, "");
      const ctl = new AbortController(), listening = counted(ctl.signal), pending = get(2.6, ctl.signal).then(() => "drawn", (e) => e.name);
      await until(() => existsSync(reached), 15_000);
      ctl.abort();
      const ended = await Promise.race([pending, sleep(10_000).then(() => "still reading")]);
      rmSync(hold, { force: true });
      const next = (await get(1.8)).data, size = api.frameCacheSize(d);
      const fresh = (await api.frameImage(d, 1.8, { scale: 0.25, format: "png" })).data;
      check(`${name}: an aborted request ends while its decoder is still silent, keeps the Renderer and leaves no listener, and the next picture is a fresh Renderer's`,
        ended === "AbortError" && size === 1 && next.equals(fresh) && listening.size === 0, { ended, size, same: next.equals(fresh), listeners: listening.size });
      await api.closeFrameCache(d);
    }
  } finally { rmSync(hold, { force: true }); process.env.PATH = was; }
}

// ---------------------------------------------------------------- a drag reads the proxy once it is built
console.log("proxy built during a session");
{
  const { proxyBuilding } = await import("../src/proxy.ts");
  const { FrameSource } = await import("../src/media.ts");
  const { heldFiles } = await import("../src/holds.ts");
  const big = join(media, "late-proxy.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=2,hue=h=270", "-pix_fmt", "yuv420p", "-c:v", "libx264", big);
  const d = join(tmp, "late-proxy");
  api.create(d, { preset: "square" });
  await applyLatest(d, [{ op: "add_clip", track: "main", src: big, duration: 2 }]);
  const read = FrameSource.prototype.readAt, seen: { light: boolean; proxy: string | null; source: unknown }[] = [];
  FrameSource.prototype.readAt = function (this: any, u: number) { seen.push({ light: !!this.o.interactive, proxy: this.proxy, source: this }); return read.call(this, u); };
  try {
    const get = (t: number, light: boolean) => api.frameImage(d, t, { scale: 0.25, reuse: true, light });
    await get(0.5, false);
    const exact = seen.at(-1)!.source;
    await get(0.5, true);
    const before = seen.at(-1)!.proxy;
    await proxyBuilding();
    await get(1.2, true);
    const after = seen.at(-1)!.proxy;
    await get(1.4, false);
    check("the drag's next picture after the proxy is built reads it, and the exact Renderer stays", before === null && !!after && seen.at(-1)!.source === exact && seen.at(-1)!.proxy === null,
      { before, after, sameExact: seen.at(-1)!.source === exact });
    await api.closeFrameCache(d);
    check("  and closing releases the proxy's hold", !after || !heldFiles().has(realpathSync(after)), [...heldFiles()]);
  } finally { FrameSource.prototype.readAt = read; }
}

// ---------------------------------------------------------------- dashboard thumbnails
console.log("dashboard thumbnails");
{
  const { startDashboard } = await import("../src/ui.ts");
  const { Renderer } = await import("../src/render.ts");
  const home = join(tmp, "thumb-projects"), names = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
  mkdirSync(home);
  for (const n of names) {
    api.create(join(home, n), { preset: "square" });
    await applyLatest(join(home, n), [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2 }]);
  }
  const db = await startDashboard(home, { port: 0 });
  const thumb = (n: string) => raw(`/api/projects/${n}/thumb`, { port: db.port });
  const one = await thumb("p1");
  check("a dashboard thumbnail takes no editor Renderer", one.status === 200 && api.frameCacheSize(realpathSync(join(home, "p1"))) === 0, { status: one.status, size: api.frameCacheSize(realpathSync(join(home, "p1"))) });
  const draw = Renderer.prototype.frame;
  let started = 0, open = () => {};
  const held = new Promise<void>((ok) => (open = ok)), signals: (AbortSignal | undefined)[] = [];
  Renderer.prototype.frame = async function (this: any, ...a: any[]) { started++; signals.push(a[2]); await held; return (draw as any).apply(this, a); } as any;
  try {
    const gone = names.map((n) => { const rq = request({ agent: false, host: "127.0.0.1", port: db.port, path: `/api/projects/${n}/thumb` }); rq.on("error", () => {}); rq.end(); return rq; });
    await until(() => started >= 4, 10_000);
    await sleep(500);
    const atOnce = started;
    gone.forEach((rq) => rq.destroy());
    const aborted = await until(() => signals.every((s) => s?.aborted), 5000);
    open();
    Renderer.prototype.frame = async function (this: any, ...a: any[]) { started++; return (draw as any).apply(this, a); } as any;
    const last = await thumb("p1");
    check("  at most four are drawn at once, and a page that went away aborts them: those drawing stop, those waiting never start",
      atOnce === 4 && aborted && last.status === 200 && started === 5, { atOnce, aborted, started, last: last.status });
  } finally { open(); Renderer.prototype.frame = draw; db.server.closeAllConnections?.(); await new Promise((ok) => db.server.close(ok)); }
}

console.log("shorts routes");
{
  const { transcriptFile } = await import("../src/catalog.ts");
  const S = join(tmp, "shorts-src"), talk = join(media, "talk.mp4");
  /** tone in [0.8+3.8i, 3.8+3.8i], silence between: four sentences */
  const on = Array.from({ length: 4 }, (_, i) => "between(t," + (0.8 + i * 3.8).toFixed(2) + "," + (3.8 + i * 3.8).toFixed(2) + ")").join("+");
  ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=16", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*(" + on + ")':s=48000:d=16", "-pix_fmt", "yuv420p", "-c:a", "aac", talk);
  api.create(S, { preset: "youtube" });
  await applyLatest(S, [{ op: "import_media", path: talk, id: "talk" }]);
  const se = await startUi(S, { port: 0 });
  const post = (path: string, body: unknown) => jget(path, { method: "POST", body, port: se.port });
  const job = async (id: string) => { for (let i = 0; i < 1200; i++) { const j = (await jget("/api/jobs", { port: se.port })).j.jobs.find((x: any) => x.id === id); if (j.status !== "running") return j; await sleep(50); } throw new Error("job " + id + " did not end"); };
  const early = await post("/api/shorts/suggest", { asset: "talk", min: 3, max: 10 });
  check("shorts: suggest on a source that is not indexed says so", early.status === 422 && early.j.error.code === "not_indexed", early.j);
  await api.moments.index(S, { assets: ["talk"] });
  const LINES = ["Why do plants turn?", "Stems grow in shade.", "A hormone collects there.", "Farmers use this trick."];
  const words = LINES.flatMap((s, i) => { const w = s.split(" "), d = 3 / w.length; return w.map((text, k) => ({ text, start: +(0.8 + i * 3.8 + k * d).toFixed(3), end: +(0.8 + i * 3.8 + (k + 1) * d).toFixed(3) })); });
  const tf = transcriptFile(S, talk);
  mkdirSync(dirname(tf), { recursive: true });
  writeFileSync(tf, JSON.stringify({ language: "en", words, engine: "whisper", model: null }));
  const before = readFileSync(join(S, "project.json"), "utf8");
  const sug = await post("/api/shorts/suggest", { asset: "talk", min: 3, max: 10 });
  check("  suggest lists ranked candidates with their text and reasons", sug.status === 200 && sug.j.candidates.length > 0 && sug.j.candidates.every((c: any) => c.text && c.reasons.length && c.end > c.start), sug.j);
  const c = sug.j.candidates[0];
  const said = await post("/api/speech", { asset: "talk", from: 2, limit: 2 }), found = await post("/api/speech", { asset: "talk", query: "shade" });
  check("passages: the page reads numbered sentences a page at a time with the revision and the transcript they belong to, and searches them", said.status === 200 && said.j.revision === JSON.parse(before).revision && /^[0-9a-f]{16}$/.test(said.j.transcript)
    && said.j.passages_total === 4 && said.j.passages.map((x: any) => x.n + " " + x.text).join("|") === "2 Stems grow in shade.|3 A hormone collects there." && said.j.next === 4 && found.j.found === 1 && found.j.passages[0].n === 2, [said.j, found.j]);
  const unread = [await post("/api/speech", { asset: "talk", out: "x" }), await post("/api/speech", { asset: "talk", from: 0 }), await post("/api/speech", { asset: "nope" })];
  check("  an unknown field, a number out of range and an unknown asset are refused, and reading saved nothing", unread.every((r) => r.status >= 400 && r.j.ok === false) && unread[2].j.error.code === "not_found" && readFileSync(join(S, "project.json"), "utf8") === before, unread.map((r) => r.j));
  const refusals = [await post("/api/shorts/make", { asset: "talk", picks: [], captions: "tiktok" }), await post("/api/shorts/make", { asset: "talk", picks: [{ start: c.start, end: c.end }], output: join(tmp, "elsewhere") }),
    await post("/api/shorts/suggest", { asset: "talk", out: "x" })];
  check("  no pick, a path from the page, and an unknown field are refused before a job", refusals.every((r) => r.status >= 400) && !existsSync(join(tmp, "elsewhere")) && !(await jget("/api/jobs", { port: se.port })).j.jobs.some((x: any) => x.kind === "shorts"), refusals.map((r) => r.j));
  const started = await post("/api/shorts/make", { asset: "talk", picks: [{ start: c.start, end: c.end, title: "Một" }, { start: 8.3, end: 15.2, title: "Hai" }] });
  const done = await job(started.j.id);
  const out = done.result?.output as string;
  check("  make runs as a job writing into a new folder of renders/ the server names, and leaves the source as it was", started.j.kind === "shorts" && done.status === "done" && done.result.shorts.length === 2
    && dirname(out) === join(se.project, "renders") && /^shorts-/.test(basename(out)) && existsSync(join(out, "Một", "project.json")) && readFileSync(join(S, "project.json"), "utf8") === before, done);
  check("  and the result gives the command that opens them", String(started.j.command).startsWith("agentcut ui ") && started.j.output === out && String(started.j.command).includes(basename(out)), started.j);
  const opened = await post("/api/shorts/open", { folder: done.result.shorts[0].folder });
  const there = opened.j.url ? await jget("/api/state", { port: Number(new URL(opened.j.url).port) }) : null;
  check("  open starts that short's own editor", opened.status === 200 && there?.j.ok && there.j.timeline.name === "Một", { opened: opened.j });
  const again = await post("/api/shorts/open", { folder: done.result.shorts[0].folder });
  check("    once: a second open answers with the same editor", again.j.url === opened.j.url, again.j);
  const foreign = [await post("/api/shorts/open", { folder: S }), await post("/api/shorts/open", { folder: dir }), await post("/api/shorts/open", { folder: join(out, "..", "..") }), await post("/api/shorts/open", {})];
  check("    a folder this editor did not make is not_found", foreign.every((r) => r.status === 404), foreign.map((r) => r.j));
  const second = await job((await post("/api/shorts/make", { asset: "talk", picks: [{ start: 8.3, end: 15.2, title: "Hai" }], captions: "off" })).j.id);
  check("  a later batch is its own folder; captions false makes none", second.status === "done" && second.result.output !== out && second.result.shorts[0].captions.off.code === "captions_off", second);
  // a second source whose index is held in ffmpeg, so an index is running while the next requests arrive
  const bin = join(tmp, "shorts-bin"), release = join(tmp, "shorts-release"), more = join(media, "held.mp4");
  copyFileSync(talk, more);
  await applyLatest(S, [{ op: "import_media", path: more, id: "held" }]);
  fakeBin(bin, "ffmpeg", `${ARGS}while (args.some((a) => a.endsWith("held.mp4")) && !fs.existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 25));
${passThrough(realBin("ffmpeg"))}`);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  try {
    const idx = await post("/api/moments/index", {}), same = await post("/api/moments/index", {}), withWords = await post("/api/moments/index", { words: true, assets: ["held"] });
    check("  an index with words is busy while one without them runs; the same request joins it", idx.status === 200 && same.j.id === idx.j.id && same.j.joined === true
      && withWords.status === 409 && withWords.j.error.code === "busy", { idx: idx.j, same: same.j, withWords: withWords.j });
    const faces = await post("/api/moments/index", { subjects: true });
    check("  and one that asks for faces is busy too", faces.status === 409 && faces.j.error.code === "busy", faces.j);
    writeFileSync(release, "");
    await job(idx.j.id);
  } finally { writeFileSync(release, ""); process.env.PATH = PATH; }
  se.server.closeAllConnections?.();
  await new Promise((ok) => se.server.close(ok));
  const gone = await fetch(opened.j.url).then(() => false, () => true);
  check("  closing the editor closes the editors it opened", gone, opened.j.url);
}

// ---------------------------------------------------------------- the region picker's picture: a clip's own, at a moment, as match_color measures it
console.log("match picture");
{
  const P = join(tmp, "picture"), file = join(media, "turn.mp4");
  // red for the first source second, blue for the second
  ff("-f", "lavfi", "-i", "color=c=red:size=320x180:rate=30:duration=1", "-f", "lavfi", "-i", "color=c=blue:size=320x180:rate=30:duration=1", "-filter_complex", "[0][1]concat=n=2:v=1,format=yuv420p", file);
  api.create(P, { preset: "square" });
  await applyLatest(P, [
    { op: "add_clip", track: "main", src: file, id: "plain" },
    { op: "add_clip", track: "main", src: file, id: "back", reverse: true },
    { op: "add_clip", track: "main", src: file, id: "held", in: 1.5, duration: 1, freeze: true },
    { op: "add_clip", track: "main", src: file, id: "ramp", duration: 1 },
    { op: "set_keyframes", id: "ramp", prop: "speed", keyframes: [[0, 2], [1, 2]] },
    { op: "add_clip", track: "main", src: join(media, "p.jpg"), id: "still", duration: 1 },
    { op: "add_clip", track: "text", text: "Hi", at: 0, duration: 1, id: "words" },
  ]);
  const srv = await startUi(P, { port: 0 });
  try {
    const tl = (await api.info(P, "json")) as any, rev = tl.revision as number;
    const at = async (id: string, local: number, revision = rev) => {
      const start = tl.timeline.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id).start;
      const r = await fetch(`${srv.url.replace(/\/$/, "")}/api/match-picture?id=${id}&t=${start + local}&revision=${revision}`);
      if (!r.ok) return { status: r.status, code: ((await r.json()) as any).error.code as string };
      const png = join(tmp, "picture.png");
      writeFileSync(png, Buffer.from(await r.arrayBuffer()));
      const px = spawnSync("ffmpeg", ["-v", "error", "-i", png, "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout;
      return { status: r.status, type: r.headers.get("content-type"), size: (probeJson(png) as any).streams[0], colour: px[0] > px[2] + 100 ? "red" : px[2] > px[0] + 100 ? "blue" : "other" };
    };
    const plain = [await at("plain", 0.5), await at("plain", 1.5)];
    check("it is a PNG of the clip's own picture, 640 px on its longest side", plain[0].status === 200 && plain[0].type === "image/png" && plain[0].size?.width === 640 && plain[0].size?.height === 360, plain[0]);
    const colours = [plain[0].colour, plain[1].colour, (await at("back", 0.5)).colour, (await at("held", 0.1)).colour, (await at("held", 0.9)).colour, (await at("ramp", 0.25)).colour, (await at("ramp", 0.75)).colour];
    check("  of the moment's source frame: forward, reversed, frozen and under a speed ramp", colours.join() === "red,blue,blue,blue,blue,red,blue", colours);
    check("  and an image has one", (await at("still", 0.5)).status === 200);
    const refused = [await at("plain", 0.5, rev - 1), await at("words", 0.5), await at("plain", 99)];
    check("  a revision that is not the project's, a text clip and a time outside the clip are refused as match_color refuses them", refused.map((r) => r.code).join() === "conflict,bad_type,bad_value", refused);
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise((ok) => srv.server.close(ok));
  }
}

// ---------------------------------------------------------------- the zoom dialog's two requests: suggestions and the frame of a batch not yet applied
console.log("zoom suggestions and the preview of a batch");
{
  const P = join(tmp, "zoom"), file = join(media, "zoom.mp4");
  ff("-f", "lavfi", "-i", "color=c=0x808080:size=640x360:rate=30:duration=6", "-vf", "drawbox=x=432:y=92:w=32:h=32:color=red:t=fill", "-pix_fmt", "yuv420p", file);
  api.create(P, { preset: "youtube" });
  await applyLatest(P, [{ op: "add_clip", track: "main", src: file, id: "shot" }]);
  const srv = await startUi(P, { port: 0 });
  try {
    const rev = (await api.info(P)).revision, before = readFileSync(join(P, "project.json"), "utf8");
    const post = async (path: string, body: unknown) => {
      const r = await fetch(new URL(path, srv.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return r.headers.get("content-type") === "image/jpeg" ? { status: r.status, picture: Buffer.from(await r.arrayBuffer()), j: null as any } : { status: r.status, picture: null, j: (await r.json()) as any };
    };
    const asked = await post("/api/zoom-suggest", { id: "shot" });
    check("a still scene: no suggestion, at the project's revision", asked.status === 200 && asked.j.zooms.length === 0 && asked.j.revision === rev, asked.j);
    const ops = [{ op: "add_zoom", id: "shot", region: ["60%", "20%", "20%", "20%"], start: 1, end: 5 }];
    const red = (jpg: Buffer) => { const f = join(tmp, "preview.jpg"); writeFileSync(f, jpg); const p = spawnSync("ffmpeg", ["-v", "error", "-i", f, "-vf", "format=rgb24,crop=1:1:iw/2:ih/2", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout; return p[0] > 180 && p[1] < 80; };
    const shot = await post("/api/ops-frame", { ops, t: 3, revision: rev });
    check("the preview is the frame the batch would draw: the asked part in the middle", shot.status === 200 && !!shot.picture && red(shot.picture), shot.j);
    const stale = await post("/api/ops-frame", { ops, t: 3, revision: rev - 1 }), bad = await post("/api/ops-frame", { ops: [{ ...ops[0], end: 1.1 }], t: 1, revision: rev });
    check("  a stale revision and an op that would be refused are refused the same way", stale.j?.error.code === "conflict" && bad.j?.error.code === "bad_value", [stale.j, bad.j]);
    check("  none of it saved anything", readFileSync(join(P, "project.json"), "utf8") === before);
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise((ok) => srv.server.close(ok));
  }
}

console.log("pinning from the page");
{
  const P = join(tmp, "pin-server");
  const pm = api.create(P, { preset: "square" });
  await api.apply(P, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), id: "v", duration: 2 }, { op: "add_clip", track: "overlay", type: "shape", shape: "rect", fill: "red", size: [200, 100], id: "s", at: 0, duration: 2, x: 300, y: 400 }], { revision: pm.revision });
  const srv = await startUi(P, { port: 0 });
  try {
    const post = (path: string, body: unknown) => jget(path, { port: srv.port, method: "POST", body });
    const before = readFileSync(join(P, "project.json"), "utf8");
    const at = await post("/api/pin/start", { id: "s", tl: 0.5 });
    check("pin/start answers the shape the clip has now, and saves nothing", at.status === 200 && JSON.stringify(at.j.corners) === "[[200,350],[400,350],[400,450],[200,450]]" && readFileSync(join(P, "project.json"), "utf8") === before, at.j);
    const gone = await post("/api/pin/start", { id: "s", tl: 9 }), odd = await post("/api/follow", { id: "s", target: "v", corners: at.j.corners, at: 0, output: "/x" });
    check("  a time the clip is not drawn at, and a field follow does not take, are refused", gone.j.error?.code === "not_found" && odd.j.error?.code === "bad_arg", [gone.j, odd.j]);
    check("  follow is a POST the guards cover: another origin is refused", (await jget("/api/follow", { port: srv.port, method: "POST", body: {}, origin: "http://evil.example" })).status === 403);
    const crossed = await post("/api/follow", { id: "s", target: "v", corners: [at.j.corners[0], at.j.corners[2], at.j.corners[1], at.j.corners[3]], at: 0, revision: (await api.info(P)).revision });
    const ended = async () => (await jget("/api/jobs", { port: srv.port })).j.jobs?.find((x: any) => x.id === crossed.j.id);
    await until(async () => (await ended())?.status !== "running", 30_000);
    const job = await ended();
    check("  a crossed shape fails the job with bad_value and saves nothing", job?.status === "failed" && job.error.code === "bad_value" && readFileSync(join(P, "project.json"), "utf8") === before, [crossed.j, job]);
    // Follow is a write at the page's revision: what changes under it in the two clips it reads is a conflict, never overwritten
    const hold = join(tmp, "follow-hold"), fake = fakePath(join(tmp, "fake-follow"));
    writeFake(fake, `#!/usr/bin/env node
import { existsSync } from "node:fs";
if (process.argv.at(-1) === "pass") process.exit(0);
while (existsSync(${JSON.stringify(hold)})) await new Promise((r) => setTimeout(r, 20));
const job = JSON.parse(process.argv.at(-1)), n = Math.round(job.duration * job.fps);
process.stdout.write(JSON.stringify({ samples: Array.from({ length: n }, (_, i) => ({ q: job.quad.map(([u, v]) => [u + 0.001 * (i - job.at), v]) })), shot: [null, null] }));
`);
    const uvWas = process.env.AGENTCUT_UV;
    process.env.AGENTCUT_UV = fake;
    try {
      const now = async () => (await api.info(P)).revision as number;
      const done = async (id: string) => { const get = async () => (await jget("/api/jobs", { port: srv.port })).j.jobs.find((x: any) => x.id === id); await until(async () => (await get())?.status !== "running", 30_000); return get(); };
      const clip = () => JSON.parse(readFileSync(join(P, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "s");
      const ask = async (revision: number, dx: number) => (await post("/api/follow", { id: "s", target: "v", corners: at.j.corners.map(([x, y]: number[]) => [x + dx, y]), at: 0, revision })).j;
      const none = await post("/api/follow", { id: "s", target: "v", corners: at.j.corners, at: 0 });
      check("  follow without a revision is refused", none.j.error?.code === "missing_revision", none.j);
      const old = await now();
      await api.apply(P, [{ op: "add_marker", t: 1 }], { revision: old });
      const stale = await done((await ask(old, 0)).id);
      check("  a stale revision is a conflict", stale?.status === "failed" && stale.error.code === "conflict" && !clip().keyframes, stale);
      writeFileSync(hold, "");
      const moved = await ask(await now(), 1);
      await api.apply(P, [{ op: "update_clip", id: "v", set: { x: 500 } }], { revision: await now() });
      rmSync(hold);
      const lost = await done(moved.id);
      check("  the video moved while it was followed: a conflict, nothing written", lost?.status === "failed" && lost.error.code === "conflict" && !clip().keyframes, lost);
      writeFileSync(hold, "");
      const kept = await ask(await now(), 2);
      await api.apply(P, [{ op: "add_marker", t: 1.5 }], { revision: await now() });
      rmSync(hold);
      const ok = await done(kept.id);
      check("  an edit elsewhere meanwhile is a conflict too; following again at the new revision lands", ok?.status === "failed" && ok.error.code === "conflict" && (await done((await ask(await now(), 2)).id))?.status === "done" && !!clip().keyframes?.corners, ok);
    } finally { process.env.AGENTCUT_UV = uvWas; }
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise((ok) => srv.server.close(ok));
  }
}

if (!process.argv.includes("--keep")) await removeTmp(tmp);
console.log(failures() ? `\n${failures()} FAILED` : "\nall ui checks passed");
process.exit(failures() ? 1 : 0);
