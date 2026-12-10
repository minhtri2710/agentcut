// `agentcut ui`: local web UI (127.0.0.1 only) to watch and steer a project. Every edit goes through api.apply with the
// revision the page saw, so a stale page gets a "conflict" instead of overwriting an agent's work. Changes made by other
// processes (CLI/MCP) are picked up by polling project.json and pushed to the page over Server-Sent Events.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unwatchFile, utimesSync, watchFile } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { peaks } from "./analyze.ts";
import * as api from "./api.ts";
import { capPreviews } from "./cache.ts";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { CHAT_CLIS, type ChatCli, chatEngine, runChat } from "./chat.ts";
import { JobRunner, type JobRecord } from "./jobs.ts";
import { libraryStill } from "./library.ts";
import { alphaDecoder, AUDIO_EXT, IMAGE_EXT, seekArgs } from "./media.ts";
import { type Asset, EditError, PRESETS, resolve as resolveTimeline, totalDuration, type Dict, type VideoFacts } from "./model.ts";
import { own } from "./own.ts";
import { run } from "./proc.ts";
import { Project, UI_AUTHOR } from "./project.ts";
import { copyFile, ensureDir, linkRefusal, notWritable, removeTemp, writeFile } from "./safe-write.ts";
import { ASSETS, PAGE } from "./ui/page.gen.ts";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".json": "application/json",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac", ".ogg": "audio/ogg",
  ".fcpxml": "application/xml", ".otio": "application/json",
};
/** The largest file /api/upload takes, in MB: AGENTCUT_UPLOAD_MAX_MB, default 4096 (a long 4K phone or camera clip), 0 = no limit. A drop past it is
 *  refused, so one wrong file cannot fill the disk the project is on; a file of any size can still be imported by its path. */
export const UPLOAD_MAX_MB = () => {
  const v = process.env.AGENTCUT_UPLOAD_MAX_MB, n = v === undefined ? 4096 : Number(v);
  // Number("") and Number(" ") are 0, which would silently mean no limit
  if (v?.trim() === "" || !Number.isFinite(n) || n < 0) throw new EditError(`AGENTCUT_UPLOAD_MAX_MB must be a number of MB >= 0, got ${JSON.stringify(v)}`, "bad_value", "e.g. 4096; 0 = no limit");
  return n;
};
const STATUS: Record<string, number> = { too_large: 413, conflict: 409, busy: 409, bad_revision: 400, missing_revision: 400, forbidden: 403, not_found: 404, bad_json: 400, bad_request: 400 };
const PEAK_RATE = 50;
const EXPORT_FORMATS = [".mp4", ".mov", ".webm", ".mkv", ".gif", ".wav", ".mp3", ".m4a", ".flac", ".png", ".webp"];
const SERVED_DIRS = ["renders", "previews"]; // besides project assets, only outputs are served
/** what a file dropped on the page may be: the media import_media takes */
const UPLOAD_EXT = new Set([...IMAGE_EXT, ...AUDIO_EXT, ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".gif", ".json"]);
const THUMB_CONCURRENCY = 4;
const THUMB_TIMEOUT_MS = 30_000;
const THUMB_PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="160" height="90" fill="#23252a"/><path d="M48 62l22-23 12 12 12-8 18 19z" fill="#535963"/></svg>';
const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

/** Simple async semaphore so bursts of thumbnail/preview requests do not spawn unbounded ffmpeg processes. */
function makeLimiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((ok) => queue.push(ok));
    active++;
    try { return await fn(); }
    finally { active--; queue.shift()?.(); }
  };
}
const limitThumb = makeLimiter(THUMB_CONCURRENCY);

export async function startUi(project: string | undefined, o: { port?: number } = {}) {
  if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 0 && o.port <= 65535)) throw new EditError(`port must be a whole number from 0 to 65535, got ${JSON.stringify(o.port)}`, "bad_value", "e.g. 4810; 0 picks a free port");
  const p = api.openProject(project);
  const root = p.root;
  const clients = new Set<ServerResponse>();
  const runner = new JobRunner();
  const playing = new Map<string, JobRecord>(); // play output path -> running job
  let preparing: JobRecord | null = null; // the running prepare job: a second request joins it
  const thumbs = new Map<string, Promise<Buffer>>();
  const waves = new Map<string, Promise<number[]>>();
  const cacheDir = join(root, "previews", "ui");
  const chat: { ctl?: AbortController; session?: string; cli?: ChatCli } = {}; // the chat panel's agent run (one at a time), the conversation it continues and the CLI that holds it
  let assetsKey: string | undefined;
  let assets: Record<string, Asset> | undefined;

  const state = async (): Promise<Dict> => ({ ...(await api.info(root, "json")), history: p.history() });
  const send = (res: ServerResponse, event: string, data: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const broadcast = (event: string, data: unknown) => { for (const c of clients) send(c, event, data); };
  const fileUrl = (abs: string) => "/files/" + relative(root, abs).split(sep).map(encodeURIComponent).join("/");

  const server = serve(route);

  async function route(req: IncomingMessage, res: ServerResponse) {
    const g = guard(req, res, server);
    if (!g) return;
    const { url, path } = g;
    if (req.method === "POST" && path === "/api/upload") return json(res, 200, { ok: true, path: await upload(req, url.searchParams.get("name")) });

    if (req.method === "GET" && (path === "/" || path.startsWith("/assets/"))) return page(req, res, path, PAGE);
    if (req.method === "GET" && path === "/api/state") return json(res, 200, { ok: true, ...(await state()) });
    if (req.method === "GET" && path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      let ping: ReturnType<typeof setInterval> | undefined;
      req.on("close", () => { clearInterval(ping); clients.delete(res); });
      // added to the clients only once the state is in hand, so no newer broadcast is followed by this older one
      let s: Dict;
      try { s = await state(); }
      catch (e) { // the stream ends after the named error: the cure (an entry removed) does not touch project.json, so only a new connection finds the state again
        if (!res.destroyed) { send(res, "error", errJson(e)); res.end(); }
        return;
      }
      if (res.destroyed) return;
      clients.add(res);
      send(res, "state", s);
      ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n"); }, 20_000);
      ping.unref?.();
      return;
    }
    if (req.method === "GET" && path === "/api/frame") {
      const t = Number(url.searchParams.get("t") ?? 0), scale = Number(url.searchParams.get("scale") ?? 0.5);
      if (!Number.isFinite(t) || !Number.isFinite(scale)) throw new EditError("t and scale must be numbers", "bad_request");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const r = await api.frameImage(root, Math.max(0, t), { scale: Math.min(1, Math.max(0.1, scale)), reuse: true, signal: gone.signal });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store", "x-revision": String(r.revision) });
      return res.end(r.data);
    }
    if (req.method === "GET" && path.startsWith("/api/thumb/")) {
      const a = asset(path.slice("/api/thumb/".length));
      const image = a.kind === "image", requested = Math.max(0, Number(url.searchParams.get("t")) || 0);
      const t = image ? 0 : requested;
      const alpha = a.alpha === true, facts = a.kind === "video" ? (a as Dict as VideoFacts) : undefined;
      const st = statSync(a.abs, { throwIfNoEntry: false }), key = `${a.abs}|${st?.mtimeMs}|${st?.size}|${t.toFixed(6)}`; // the file changing (relinked, or replaced in place) is a new picture
      if (!thumbs.has(key)) { if (thumbs.size > 500) thumbs.clear(); thumbs.set(key, thumbnail(a.abs, t, alpha, facts, a.fps).catch((e) => { thumbs.delete(key); throw e; })); }
      try {
        const thumb = await thumbs.get(key);
        res.writeHead(200, { "content-type": alpha ? "image/png" : "image/jpeg", "cache-control": "no-cache" });
        return res.end(thumb);
      } catch (e) {
        if (!url.searchParams.has("placeholder")) throw e;
        res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
        return res.end(THUMB_PLACEHOLDER);
      }
    }
    if (req.method === "GET" && path.startsWith("/api/peaks/")) { // a clip's waveform: PEAK_RATE peaks per second of the asset's sound, computed once per file version
      const a = asset(path.slice("/api/peaks/".length)), st = statSync(a.abs, { throwIfNoEntry: false }), key = `${a.abs}|${st?.mtimeMs}|${st?.size}`;
      if (!waves.has(key)) { if (waves.size > 100) waves.clear(); waves.set(key, peaks(a.abs, PEAK_RATE).catch((e) => { waves.delete(key); throw e; })); }
      return json(res, 200, { ok: true, rate: PEAK_RATE, peaks: await waves.get(key) });
    }
    if (req.method === "GET" && path.startsWith("/api/library/")) { // a look, effect, transition or text preset as a still (library.ts)
      const [kind, name, ...rest] = path.slice("/api/library/".length).split("/");
      if (rest.length) throw new EditError(`no library item ${path}`, "not_found");
      return sendFile(req, res, await libraryStill(p, kind, name));
    }
    if (req.method === "GET" && path === "/api/chat") return json(res, 200, { ok: true, ...chatEngine(), busy: !!chat.ctl, session: chat.session ?? null, cli: chat.cli ?? null });
    if (req.method === "GET" && path.startsWith("/media/")) return sendFile(req, res, asset(path.slice("/media/".length)).abs);
    if (req.method === "GET" && path.startsWith("/files/")) return sendFile(req, res, servedFile(path.slice("/files/".length)));
    if (req.method === "GET" && path.startsWith("/api/jobs/")) {
      const m = runner.get(path.slice("/api/jobs/".length));
      return m ? json(res, 200, { ok: true, ...m.record }) : json(res, 404, { ok: false, error: { code: "not_found", message: "no such job" } });
    }

    if (req.method === "POST") {
      const gone = new AbortController(); // the response closes once it is sent or the client goes away; only the second finds work still waiting
      res.on("close", () => gone.abort());
      const body = await readJson(req);
      const rev = body.revision; // as sent: no revision is missing_revision, and anything but a whole number >= 0 is bad_revision that echoes it
      if (path.startsWith("/api/activity/")) {
        if (Object.keys(body).length) throw new EditError("activity takes no body fields", "bad_arg", "post an empty JSON object for the asset id in the URL");
        const a = asset(path.slice("/api/activity/".length));
        return json(res, 200, { ok: true, ...await api.analyze.activity(a.abs, undefined, gone.signal) });
      }
      // the page is one person at one browser: its author is the server's own constant, whatever the request body says
      if (path === "/api/ops") return json(res, 200, await api.apply(root, body.ops, { revision: rev, label: body.label, author: UI_AUTHOR, signal: gone.signal }));
      if (path === "/api/undo") return json(res, 200, { ok: true, ...api.undo(root, body.steps ?? 1, rev, UI_AUTHOR) }); // steps: the history panel undoes back to an entry
      if (path === "/api/redo") return json(res, 200, { ok: true, ...api.redo(root, body.steps ?? 1, rev, UI_AUTHOR) });
      if (path === "/api/chat") return json(res, 200, { ok: true, ...startChat(body.message, body.cli) });
      if (path === "/api/chat/stop") { chat.ctl?.abort(); return json(res, 200, { ok: true, stopping: !!chat.ctl }); }
      if (path === "/api/chat/reset") { if (chat.ctl) throw new EditError("the agent is still answering", "busy", "stop it first"); chat.session = undefined; return json(res, 200, { ok: true }); }
      if (path === "/api/transcript") return json(res, 200, { ok: true, ...(await transcript(body.asset, body.language, gone.signal)) });
      if (path === "/api/review") return json(res, 200, { ok: true, revision: p.load().revision, ...(await api.review(root, { signal: gone.signal })) });
      if (path === "/api/sheet") {
        const r = await api.sheet(root, { count: Number(body.count ?? 12), cols: 4, tileWidth: 320, out: join(cacheDir, `sheet-${Date.now()}.jpg`) });
        return json(res, 200, { ok: true, ...r, url: fileUrl(r.image) });
      }
      const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(path);
      if (cancel) { // a play job shared by several requests is one job: cancelling it stops it for all of them
        const m = runner.cancel(cancel[1], "the job was cancelled");
        if (!m) throw new EditError("no such job", "not_found");
        await m.promise;
        return json(res, 200, { ok: m.record.status !== "failed", ...m.record }); // the same rule as MCP cancel_job: only a job that ended failed is not ok
      }
      if (path === "/api/placed") {
        const t = Number(body.t);
        if (!Number.isFinite(t) || t < 0) throw new EditError("t must be a finite non-negative number", "bad_request");
        return json(res, 200, { ok: true, ...(await api.placedAt(root, String(body.id), t)) });
      }
      if (path === "/api/render") return json(res, 200, { ok: true, ...render(body) });
      if (path === "/api/prepare") return json(res, 200, { ok: true, ...prepare(body.allow_download === true) });
    }
    json(res, 404, { ok: false, error: { code: "not_found", message: `${req.method} ${path}` } });
  }

  /** play=true: draft of [start,end) into previews/ui/ (cached per revision+range) for the viewer; else a normal render into renders/. */
  function render(body: Dict) {
    const kind = body.play ? "play" : "export";
    let start = Number(body.start ?? 0), end = body.end === undefined ? undefined : Number(body.end);
    let out: string | undefined;
    if (body.play) {
      const tl = resolveTimeline(p.load()), fps = tl.settings.fps, duration = totalDuration(tl);
      if (!Number.isFinite(start) || start < 0 || (end !== undefined && (!Number.isFinite(end) || end <= start)))
        throw new EditError("play range must have a finite non-negative start and an end after start", "bad_value");
      const first = Math.round(start * fps), last = Math.round(Math.min(end ?? duration, duration) * fps);
      if (last <= first) throw new EditError("play range contains no frames", "empty", "choose a range of at least one frame inside the timeline");
      start = first / fps; end = last / fps;
      out = join(cacheDir, `play-r${tl.revision}-f${first}-${last}${body.quick === true ? "-quick" : ""}.mp4`);
    }
    if (!body.play && body.format !== undefined) { // the export dialog names a format; the file goes in renders/ under the project's name, never a path from the page
      if (!EXPORT_FORMATS.includes(body.format)) throw new EditError(`unknown export format ${JSON.stringify(body.format)}`, "bad_value", `one of ${EXPORT_FORMATS.join(" ")}`);
      out = p.defaultOutput(body.format, body.draft ? "draft" : "");
    }
    if (body.play && existsSync(out!)) {
      const now = new Date(); utimesSync(out!, now, now);
      const job = runner.recordDone(kind, { result: { output: out }, url: fileUrl(out!) });
      broadcast("job", job);
      return job;
    }
    const live = body.play ? playing.get(out!) : undefined;
    if (live && !runner.get(live.id)?.ctl.signal.aborted) return live; // same range already rendering: share that job, unless it is being cancelled
    // api.render writes to a .part-<pid>- file and renames to `out` only when complete, so the cache check above never serves a half-written file
    let last = 0;
    const managed = runner.start({
      kind,
      run: (progress, signal) => api.render(root, {
        out, start, end, draft: !!body.draft || !!body.play, sheet: !body.play, workers: body.play ? 1 : undefined, signal,
        ...(body.play ? (body.quick === true ? { scale: 0.25 } : {}) : { codec: body.codec, quality: body.quality, subtitles: body.subtitles === true }),
        progress,
      }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output ?? out); j.sheet_url = r.contact_sheet ? fileUrl(r.contact_sheet) : undefined; broadcast("job", j); },
      onError: (j) => { if (!body.play && out) p.releaseOutput(out); broadcast("job", j); }, // an export that wrote nothing gives back the name it reserved
      onFinally: (j) => { if (out && playing.get(out) === j) playing.delete(out); },
    });
    if (body.play) playing.set(out!, managed.record);
    return managed.record;
  }

  /** compute mattes / vision analyses and apply the pending vision requests (the slow step not_prepared asks for) */
  function prepare(allowDownload: boolean) {
    if (preparing) return preparing;
    let last = 0;
    const managed = runner.start({
      kind: "prepare",
      run: (progress, signal) => api.prepare(root, { allowDownload, author: UI_AUTHOR, signal, progress }),
      onProgress: (j, changed) => { const now = Date.now(); if (changed || now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => { preparing = null; broadcast("job", j); },
    });
    preparing = managed.record;
    return managed.record;
  }

  /** a file dropped on the page, into <project>/media/ under its own name (name-1, name-2... when taken; never overwrites). Returns its path for import_media. */
  async function upload(req: IncomingMessage, name: string | null): Promise<string> {
    if (!name || name !== basename(name) || name.startsWith(".") || name.length > 200) throw new EditError("upload name must be a plain file name", "bad_value", "e.g. ?name=clip.mp4");
    const ext = extname(name).toLowerCase();
    if (!UPLOAD_EXT.has(ext)) throw new EditError(`${name}: not a media file import_media takes`, "bad_type", `accepted: ${[...UPLOAD_EXT].join(" ")}`);
    const maxMb = UPLOAD_MAX_MB(), max = maxMb * 2 ** 20;
    const tooLarge = () => new EditError(`${name} is larger than the upload limit of ${maxMb} MB`, "too_large", "import it by its path instead (the Media tab's path box, or import_media path=...): the project then uses the file where it is, with no copy; or raise AGENTCUT_UPLOAD_MAX_MB (0 = no limit)");
    if (max && Number(req.headers["content-length"]) > max) throw tooLarge(); // refused before a byte is written
    let got = 0;
    const capped = async function* (body: AsyncIterable<Buffer>) { for await (const c of body) { got += c.length; if (max && got > max) throw tooLarge(); yield c; } }; // a body with no length (chunked) stops at the limit
    // written in a scratch dir that cache.ts sweepStale removes after a crash, then linked into media/: a half-written file is never there
    const scratch = mkdtempSync(join(ensureDir(root, join(root, ".agentcut", "tmp")), `upload-${process.pid}-`)), part = join(scratch, "part");
    try {
      await pipeline(req, capped, createWriteStream(part, { flags: "wx" }));
      const dir = ensureDir(root, join(root, "media")), stem = name.slice(0, -ext.length);
      for (let i = 0; ; i++) {
        const dest = join(dir, i ? `${stem}-${i}${ext}` : name);
        try { linkSync(part, dest); return dest; }
        catch (e: any) { if (e.code !== "EEXIST") throw notWritable(e, dir) ?? linkRefusal(e) ?? e; }
      }
    } finally { await removeTemp(scratch); }
  }

  /** The words of an asset's sound (media seconds), kept in previews/ui/transcripts per file version and language: whisper takes a while, the page asks again on every open. */
  async function transcript(id: unknown, language: unknown, signal: AbortSignal) {
    if (typeof id !== "string" || (language !== undefined && typeof language !== "string")) throw new EditError("transcript takes {asset: id, language?: code}", "bad_request");
    const a = asset(id), st = statSync(a.abs, { throwIfNoEntry: false });
    const file = join(cacheDir, "transcripts", createHash("sha1").update(`${a.abs}|${st?.mtimeMs}|${st?.size}|${language ?? ""}`).digest("hex").slice(0, 24) + ".json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    const r = await api.analyze.transcribe(a.abs, language, undefined, undefined, undefined, signal);
    const out = { language: r.language, words: r.words };
    ensureDir(root, join(cacheDir, "transcripts"));
    writeFile(file, JSON.stringify(out), root);
    capPreviews(p, file);
    return out;
  }

  /** one message to the chat agent: its events go to every page as "chat"; the conversation goes on from the session it reports */
  function startChat(message: unknown, cli: unknown = "claude") {
    if (typeof message !== "string" || !message.trim() || message.length > 20_000) throw new EditError("a chat message is text of 1 to 20000 characters", "bad_request");
    if (!(CHAT_CLIS as readonly unknown[]).includes(cli)) throw new EditError(`unknown agent CLI ${JSON.stringify(cli)}`, "bad_request", `one of ${CHAT_CLIS.join(", ")}`);
    if (chat.ctl) throw new EditError("the agent is still answering", "busy", "wait for it, or stop it");
    const which = cli as ChatCli;
    if (chat.cli !== which) { chat.session = undefined; chat.cli = which; } // a conversation belongs to the CLI that holds it
    const ctl = new AbortController();
    const run = runChat(which, root, message, chat.session, (e) => {
      if ((e.kind === "session" || e.kind === "done") && e.session) chat.session = e.session;
      broadcast("chat", e);
    }, ctl.signal); // throws missing_dependency before anything starts
    chat.ctl = ctl;
    broadcast("chat", { kind: "user", text: message });
    run.finally(() => { chat.ctl = undefined; });
    return { started: true };
  }

  function asset(id: string): Asset & { abs: string } {
    const st = statSync(p.file, { bigint: true });
    const key = `${st.ino}|${st.size}|${st.mtimeNs}`;
    if (key !== assetsKey) {
      const loaded = p.load();
      assets = loaded.assets;
      assetsKey = key;
    }
    const a = own(assets!, id);
    if (!a?.path) throw new EditError(`no asset '${id}' in this project`, "not_found");
    return { ...a, abs: p.abs(a.path) };
  }

  function servedFile(rel: string) {
    const abs = join(root, rel);
    for (const d of SERVED_DIRS) {
      const dir = join(root, d);
      if (abs.startsWith(dir + sep) && (!existsSync(abs) || realpathSync(abs).startsWith(realpathSync(dir) + sep))) return abs; // sendFile answers 404 for a missing path or a directory
    }
    throw new EditError("only files in renders/ and previews/ are served", "forbidden");
  }

  await listen(server, o.port);
  // live sync: stat-poll survives the atomic rename used by Project.save (fs.watch on the file does not). Started only once the port is held, so a failed listen leaves nothing running.
  let lastRev = -1;
  // one push at a time, in the order the changes were seen: state() waits for Skia on the first text project, and two quick saves must not end with the older state sent last
  let pushing: Promise<void> = Promise.resolve();
  watchFile(p.file, { interval: 150 }, () => {
    pushing = pushing.then(async () => {
      try { const s = await state(); if (s.revision !== lastRev) { lastRev = s.revision; broadcast("state", s); } }
      catch (e: any) { broadcast("error", errJson(e)); }
    });
  });
  server.on("close", () => {
    unwatchFile(p.file);
    chat.ctl?.abort();
    runner.abortAll();
    for (const c of clients) c.end();
    clients.clear();
    void api.closeFrameCache(root);
  });
  const port = (server.address() as any).port;
  return { url: `http://127.0.0.1:${port}/`, port, project: root, revision: p.load().revision, server };
}

/** The checks every request passes first (DNS-rebinding / cross-site guards: only our own host, same-origin writes, no path traversal); the URL and its path, or
 *  undefined once it has answered. An upload is the file's bytes; every other POST is JSON. Neither type can be sent cross-site without a preflight, which these servers never answer. */
function guard(req: IncomingMessage, res: ServerResponse, server: ReturnType<typeof createServer>): { url: URL; path: string } | undefined {
  let url: URL, path: string;
  try { url = new URL(req.url ?? "/", "http://x"); path = decodeURIComponent(url.pathname); }
  catch { throw new EditError("the request target is not a valid URL path", "bad_request"); }
  const port = (server.address() as any).port;
  if (!new Set([`127.0.0.1:${port}`, `localhost:${port}`]).has(req.headers.host ?? "")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "bad host" } });
  if (path.split(/[/\\]/).includes("..") || path.includes("\0")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "path traversal rejected" } });
  // another site's page may not make this one compute or read anything (an <img> or fetch to the loopback port); opening the page from a link is fine
  if (req.headers["sec-fetch-site"] === "cross-site" && !(path === "/" && req.headers["sec-fetch-mode"] === "navigate")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "cross-site request" } });
  if (req.method === "POST") {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "cross-origin request" } });
    const want = path === "/api/upload" ? "application/octet-stream" : "application/json";
    if (!String(req.headers["content-type"]).startsWith(want)) return void json(res, 415, { ok: false, error: { code: "bad_request", message: `POST ${path === "/api/upload" ? "/api/upload takes the file as" : "bodies must be"} ${want}` } });
  }
  return { url, path };
}

/** A server's answers: an EditError as its status (STATUS, else 422) with the error JSON; anything else 500. */
function serve(route: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>) {
  return createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
    try { await route(req, res); }
    catch (e: any) {
      const status = e instanceof EditError ? (STATUS[e.code] ?? 422) : 500;
      if (!res.headersSent) json(res, status, { ok: false, error: errJson(e) }); else res.end();
    }
  });
}

/** `agentcut ui` on a folder that holds no project: the projects in its subfolders, each with a picture, to open, duplicate or create. Opening one starts its editor
 *  (startUi, on a free port, once per project) and the page goes there. */
export async function startDashboard(dir: string, o: { port?: number } = {}) {
  if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 0 && o.port <= 65535)) throw new EditError(`port must be a whole number from 0 to 65535, got ${JSON.stringify(o.port)}`, "bad_value", "e.g. 4810; 0 picks a free port");
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new EditError(`${dir} is not a folder`, "not_found", "pass a project folder, or a folder of projects");
  const root = realpathSync(dir);
  const editors = new Map<string, Promise<Awaited<ReturnType<typeof startUi>>>>();
  /** a project folder of this dashboard by its name: one path segment, an existing real project directory unless `fresh` (then free) */
  const folder = (name: unknown, fresh = false) => {
    if (typeof name !== "string" || !/^[^/\\\0]+$/.test(name) || name.startsWith(".")) throw new EditError(`'${String(name)}' is not a project folder name`, "bad_value", "one folder name, not starting with a dot");
    const d = join(root, name), st = lstatSync(d, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new EditError(`${name} is a symlink`, "unsafe_path", "AgentCut never opens or duplicates symlinked project folders");
    const has = !!st?.isDirectory() && existsSync(join(d, "project.json"));
    if (fresh ? !!st : !has) throw new EditError(fresh ? `${name} already exists` : `no project ${name}`, fresh ? "exists" : "not_found");
    return d;
  };
  const projects = () => readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(root, e.name, "project.json"))).map((e) => {
    const file = join(root, e.name, "project.json"), modified = statSync(file).mtimeMs;
    try {
      const tl = new Project(join(root, e.name)).load(); // the editor's read: a damaged project.json is its error here, not 'rev undefined'
      return { name: e.name, modified, revision: tl.revision, width: tl.settings.width, height: tl.settings.height, duration: +totalDuration(resolveTimeline(tl)).toFixed(2) };
    } catch (err: any) { return { name: e.name, modified, error: String(err?.message ?? err) }; }
  }).sort((a, b) => b.modified - a.modified);
  const server = serve(async (req, res) => {
    const g = guard(req, res, server);
    if (!g) return;
    const { path } = g;
    if (req.method === "GET" && (path === "/" || path.startsWith("/assets/"))) return page(req, res, path, DASH_PAGE);
    if (req.method === "GET" && path === "/api/projects") return json(res, 200, { ok: true, dir: root, presets: Object.keys(PRESETS), projects: projects() });
    const thumb = /^\/api\/projects\/([^/]+)\/thumb$/.exec(path);
    if (req.method === "GET" && thumb) {
      const d = folder(thumb[1]), tl = new Project(d).load();
      const r = await api.frameImage(d, +(totalDuration(resolveTimeline(tl)) * 0.25).toFixed(3), { scale: 240 / Math.max(tl.settings.width, tl.settings.height), reuse: true });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
      return res.end(r.data);
    }
    if (req.method !== "POST") return json(res, 404, { ok: false, error: { code: "not_found", message: "no such route" } });
    const body = await readJson(req);
    if (path === "/api/create") { const d = folder(body.name, true); api.create(d, { preset: body.preset }); return json(res, 200, { ok: true, name: body.name }); }
    if (path === "/api/duplicate") {
      const from = folder(body.name), to = folder(body.as, true);
      const srcTl = new Project(from).load(); // validate source project.json BEFORE creating the destination folder
      const ownNames = new Set(["project.json", ".agentcut", "previews", "renders"]);
      api.create(to, { empty: true }); // the folders and history of a project; then its timeline and every plain file beside it
      try {
        copyProjectTree(from, to, to, ownNames);
        writeFile(join(to, "project.json"), JSON.stringify({ ...srcTl, name: body.as }, null, 2), to);
      } catch (e) {
        rmSync(to, { recursive: true, force: true });
        throw e;
      }
      return json(res, 200, { ok: true, name: body.as });
    }
    if (path === "/api/open") {
      const d = folder(body.name);
      if (!editors.has(d)) editors.set(d, startUi(d, { port: 0 }).catch((e) => { editors.delete(d); throw e; }));
      return json(res, 200, { ok: true, url: (await editors.get(d)!).url });
    }
    return json(res, 404, { ok: false, error: { code: "not_found", message: "no such route" } });
  });
  await listen(server, o.port);
  server.on("close", () => { for (const e of editors.values()) e.then((u) => { u.server.closeAllConnections?.(); u.server.close(); }, () => {}); });
  const port = (server.address() as any).port;
  return { url: `http://127.0.0.1:${port}/`, port, dashboard: root, projects: projects().length, server };
}

/** listen on 127.0.0.1 only; a port in use is port_in_use */
function listen(server: ReturnType<typeof createServer>, port = 4810) {
  return new Promise<void>((ok, fail) => {
    server.once("error", (e: any) => fail(e.code === "EADDRINUSE" ? new EditError(`port ${port} is in use`, "port_in_use", "pass --port N (or --port 0 for any free port)") : e));
    server.listen(port, "127.0.0.1", ok);
  });
}

const DASH_PAGE = PAGE.replace('<div id="app">', '<div id="app" data-dashboard>');
const ASSET_TYPE: Record<string, string> = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
/** gzip of each text, made once: the page and its assets do not change while the process runs */
const gzipped = new Map<string, Buffer>();
/** The page ("/", never cached: it names the assets of this build) or one of its assets (/assets/<name>: the name is a hash of the text, so the browser
 *  keeps it for good), gzipped when the browser accepts it. An unknown asset is 404. */
function page(req: IncomingMessage, res: ServerResponse, path: string, html: string) {
  const name = path.slice("/assets/".length), text = path === "/" ? html : Object.hasOwn(ASSETS, name) ? ASSETS[name] : undefined;
  if (text === undefined) return json(res, 404, { ok: false, error: { code: "not_found", message: `no asset ${name}` } });
  const head: Record<string, string> = path === "/" ? { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP }
    : { "content-type": ASSET_TYPE[extname(name)] ?? "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" };
  head.vary = "accept-encoding";
  if (!acceptsGzip(String(req.headers["accept-encoding"] ?? ""))) { res.writeHead(200, head); return res.end(text); }
  let gz = gzipped.get(text);
  if (!gz) gzipped.set(text, (gz = gzipSync(text)));
  res.writeHead(200, { ...head, "content-encoding": "gzip" });
  res.end(gz);
}

/** gzip is named in Accept-Encoding with a q above 0 (gzip;q=0 refuses it) */
export const acceptsGzip = (h: string) => h.split(",").some((part) => {
  const [enc, ...params] = part.split(";").map((x) => x.trim());
  const q = params.find((x) => x.startsWith("q="));
  return enc.toLowerCase() === "gzip" && (q === undefined || parseFloat(q.slice(2)) > 0);
});

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Copy real directories and regular files from `src` to `dst`, refusing symlinks (never follows links outside the source project). */
function copyProjectTree(src: string, dst: string, base: string, skipRoot?: Set<string>) {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (skipRoot?.has(e.name)) continue;
    const from = join(src, e.name), to = join(dst, e.name);
    if (e.isSymbolicLink()) throw new EditError(`cannot duplicate symlink '${e.name}'`, "unsafe_path", "replace symlinks inside the project with regular files or directories before duplicating");
    if (e.isDirectory()) { ensureDir(base, to); copyProjectTree(from, to, base); }
    else if (e.isFile()) copyFile(from, to, base);
  }
}

function errJson(e: any) {
  if (e instanceof EditError) return e.toJSON();
  return { code: "internal", message: String(e?.message ?? e) };
}

async function readJson(req: IncomingMessage): Promise<Dict> {
  const b: Buffer[] = []; let n = 0;
  for await (const c of req) { b.push(c); n += c.length; if (n > 5e6) throw new EditError("request body too large", "bad_request"); }
  try { const v = JSON.parse(Buffer.concat(b).toString("utf8") || "{}"); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch { /* below */ }
  throw new EditError("request body must be a JSON object", "bad_json");
}

/** Streams a file with HTTP Range support (needed for <video> seeking). Served under sandbox CSP so XML/HTML files cannot run script in this origin. */
function sendFile(req: IncomingMessage, res: ServerResponse, abs: string) {
  if (!isAbsolute(abs) || !isFile(abs)) return json(res, 404, { ok: false, error: { code: "not_found", message: "file not found" } });
  res.setHeader("content-security-policy", "sandbox; frame-ancestors 'none'");
  const size = statSync(abs).size, type = own(MIME, extname(abs).toLowerCase()) ?? "application/octet-stream";
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (m && size) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
    return pipe(createReadStream(abs, { start, end }), res);
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes" });
  pipe(createReadStream(abs), res);
}

const isFile = (abs: string) => statSync(abs, { throwIfNoEntry: false })?.isFile() === true;
/** a read error after the headers went out can only end the connection; it must not escape as an unhandled stream error */
function pipe(rs: ReturnType<typeof createReadStream>, res: ServerResponse) {
  rs.on("error", () => res.destroy());
  res.on("close", () => rs.destroy());
  rs.pipe(res);
}

function thumbnail(abs: string, t: number, alpha: boolean, facts?: VideoFacts & { codec?: string }, fps?: number | null): Promise<Buffer> {
  return limitThumb(async () => {
    const ss = seekArgs(t, facts, fps);
    const decoder = alphaDecoder(facts?.codec, alpha, abs);
    // rgba keeps a palette's transparency (a pal8 PNG keeps pal8 and drops its tRNS); yuvj420p keeps the JPEG of a 4:4:4 source (a PNG, a 4:4:4 video) small
    const filter = "scale=160:160:force_original_aspect_ratio=decrease," + (alpha ? "format=rgba" : "format=yuvj420p");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`thumbnail timed out for ${abs}`)), THUMB_TIMEOUT_MS);
    timer.unref?.();
    try {
      const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...ss.input, ...(decoder ? ["-c:v", decoder] : []), ...inp(abs), ...VIDEO_MAP, ...ss.output, "-frames:v", "1", "-vf", filter, "-f", "image2pipe", "-c:v", alpha ? "png" : "mjpeg", "-"],
        { binary: true, maxBuffer: 4 << 20, signal: ctl.signal });
      if (r.status === 0 && r.stdout.length) return r.stdout;
      throw new Error(`thumbnail failed for ${abs}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ""}`);
    } finally { clearTimeout(timer); }
  });
}
