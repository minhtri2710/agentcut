// `agentcut ui`: local web UI (127.0.0.1 only) to watch and steer a project. Every edit goes through api.apply with the
// revision the page saw, so a stale page gets a "conflict" instead of overwriting an agent's work. Changes made by other
// processes (CLI/MCP) are picked up by polling project.json and pushed to the page over Server-Sent Events.
import { notice } from "./notice.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, linkSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unwatchFile, utimesSync, watchFile } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { peaks } from "./analyze.ts";
import * as api from "./api.ts";
import { capPreviews } from "./cache.ts";
import { PREVIEW_MIX } from "./audio.ts";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { AUDIO_FORMATS, FORMATS, IMAGE_MIME, INTERCHANGE_FORMATS, PREVIEW_ENCODE, RENDER_EXTS } from "./formats.ts";
import { parseScope, type Scope } from "./changes.ts";
import { CHAT_CLIS, type ChatCli, chatEngine, type ChatEvent, type FrameNote, isChatCli, runChat } from "./chat.ts";
import { JobRunner, type JobRecord } from "./jobs.ts";
import { fileStamp, timelineStamps } from "./file-stamp.ts";
import { conversionStamp } from "./hdr-lut.ts";
import { holdFile, releaseFile } from "./holds.ts";
import { libraryStill } from "./library.ts";
import { chatFrameName, playName, transcriptName } from "./preview-names.ts";
import { alphaDecoder, MEDIA_EXT, seekArgs } from "./media.ts";
import { type Asset, EditError, PRESETS, resolve as resolveTimeline, totalDuration, type Dict, type Timeline, type VideoFacts } from "./model.ts";
import { own } from "./own.ts";
import { makeLimiter, run } from "./proc.ts";
import { Project, requireRevision, UI_AUTHOR } from "./project.ts";
import { PROXY_LONG_SIDE, stopProxyBuild } from "./proxy.ts";
import { copyFile, ensureDir, lexists, linkRefusal, notWritable, removeTemp, scratchDir, writeFile } from "./safe-write.ts";
import { safeName } from "./ingest.ts";
import { ASSETS, PAGE } from "./ui/page.gen.ts";

/** what /media/ and /files/ serve a file as: every render format's own type (src/formats.ts), and the other files the page opens */
const MIME: Record<string, string> = {
  ...Object.fromEntries([...Object.entries(FORMATS), ...Object.entries(AUDIO_FORMATS), ...Object.values(INTERCHANGE_FORMATS).map((f) => [f.ext, f] as const)].map(([k, f]) => [k, f.mime])), ...IMAGE_MIME,
  ".ogg": "audio/ogg", ".json": "application/json",
};
/** The largest file /api/upload takes, in MB: AGENTCUT_UPLOAD_MAX_MB, default 4096 (a long 4K phone or camera clip), 0 = no limit. A drop past it is
 *  refused, so one wrong file cannot fill the disk the project is on; a file of any size can still be imported by its path. */
const UPLOAD_MAX_MB = () => {
  const v = process.env.AGENTCUT_UPLOAD_MAX_MB, n = v === undefined ? 4096 : Number(v);
  // Number("") and Number(" ") are 0, which would silently mean no limit
  if (v?.trim() === "" || !Number.isFinite(n) || n < 0) throw new EditError(`AGENTCUT_UPLOAD_MAX_MB must be a number of MB >= 0, got ${JSON.stringify(v)}`, "bad_value", "e.g. 4096; 0 = no limit");
  return n;
};
/** A quick Play's stream: the file its encoder writes, the pages reading it, and the timer that cancels it once nobody does */
type Stream = { part?: string; readers: number; left?: boolean; timer?: ReturnType<typeof setTimeout> };
/** a quick Play nobody opened is cancelled after PLAY_UNOPENED_MS; one its last reader left, after PLAY_LEFT_MS, so a Play asked again for the same range
 *  after a Stop and a seek or two joins it (its first frames are written) instead of rendering it anew. At most one such Play goes on unread: a Play of
 *  another range and a new revision cancel it at once. While it goes on it takes CPU from the viewer's pictures (one draft render, at 1/4 scale). */
const PLAY_UNOPENED_MS = 10_000, PLAY_LEFT_MS = 30_000;
const STATUS: Record<string, number> = { too_large: 413, conflict: 409, busy: 409, rejected: 409, bad_revision: 400, missing_revision: 400, forbidden: 403, not_found: 404, bad_json: 400, bad_request: 400 };
const PEAK_RATE = 50;
/** the longest stretch of a source's sound one listen request plays, seconds */
const LISTEN_MAX = 30;
/** a waiting batch offers at most MAX_ALTS alternatives; their pictures are drawn at PROPOSAL_SCALE */
const MAX_ALTS = 4, PROPOSAL_SCALE = 0.25;
const SERVED_DIRS = ["renders", "previews"]; // besides project assets, only outputs are served
/** what a file dropped on the page may be: the media import_media takes */
const UPLOAD_EXT = new Set([...MEDIA_EXT, ".json"]);
const THUMB_CONCURRENCY = 4;
const THUMB_TIMEOUT_MS = 30_000;
const THUMB_PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="160" height="90" fill="#23252a"/><path d="M48 62l22-23 12 12 12-8 18 19z" fill="#535963"/></svg>';
const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const limitThumb = makeLimiter(THUMB_CONCURRENCY); // bursts of thumbnail requests do not spawn unbounded ffmpeg processes


export async function startUi(project: string | undefined, o: { port?: number } = {}) {
  if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 0 && o.port <= 65535)) throw new EditError(`port must be a whole number from 0 to 65535, got ${JSON.stringify(o.port)}`, "bad_value", "e.g. 4810; 0 picks a free port");
  const p = api.openProject(project);
  const root = p.root;
  const clients = new Set<ServerResponse>();
  const runner = new JobRunner();
  const playing = new Map<string, JobRecord>(); // play output path -> running job
  // a quick Play streams while it renders: its job id -> the file the encoder writes, and how many pages are reading it (when the last one leaves, the job stops)
  const streams = new Map<string, Stream>();
  /** a quick Play nobody reads (its page moved on before it opened the stream, or closed it) is cancelled after this long */
  const unread = (id: string, s: Stream, ms: number) => {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { if (s.readers === 0 && runner.get(id)?.record.status === "running") runner.cancel(id, "nobody is watching this Play"); }, ms);
    s.timer.unref?.();
  };
  /** cancel the quick Plays every reader left (after a Stop), but keep */
  const dropLeft = (keep?: string) => { for (const [id, s] of streams) if (s.left && s.readers === 0 && id !== keep) runner.cancel(id, "another Play or a new revision replaced this one"); };
  let warmed = false; // api.warmPlay ran
  let preparing: JobRecord | null = null; // the running prepare job: a second request joins it
  let importing: JobRecord | null = null; // the running folder or Drive import: one at a time
  let indexing: JobRecord | null = null; // the running moment index: a second request joins it
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const thumbs = new Map<string, Promise<Buffer>>();
  const waves = new Map<string, Promise<number[]>>();
  const cacheDir = join(root, "previews", "ui");
  const chat: { ctl?: AbortController; session?: string; cli?: ChatCli; review: boolean; token?: string; scope?: Scope } = { review: false }; // the chat panel's agent run (one at a time), the conversation it continues and the CLI that holds it; review: its edits wait for the person (off unless they turn it on), token: the review-mode run's, which its MCP server sends its batches with
  /** the batch the review-mode run waits on (one at a time: its MCP call holds until it is answered); applying: approved, being saved */
  /** one choice of the waiting batch: its label, ops, the expect that binds its apply, and the states its previews draw (in memory only, never saved) */
  type Alt = { label: string; ops: Dict[]; expect: api.Expect; before: Timeline; next: Timeline; frames: Map<string, Promise<{ data: Buffer } | { error: string }>>; stamps: { before: string; next: string }; takes: Map<string, string> };
  let pending: { id: string; alts: Alt[]; revision: number; author: string; allowInvalid: boolean; scope?: Scope; view: Dict; res: ServerResponse; applying: boolean } | undefined;
  let assetsKey: string | undefined;
  let assets: Record<string, Asset> | undefined;

  /** the chat's mode as every page shows it: review on or off, and whether a run is going on */
  /** seq: counts the mode's changes, so a page keeps the newest it heard of when an older answer arrives late */
  let modeSeq = 0;
  let starting = false; // a message's frame is being drawn: the run starts after it
  const chatMode = () => ({ review: chat.review, busy: !!chat.ctl, seq: modeSeq });
  /** the waiting edit as every page shows it; seq counts its changes (shown, answered, expired), so a page keeps the newest it heard of when an older read arrives late */
  let proposalSeq = 0;
  const proposalNews = () => ({ seq: proposalSeq, proposal: pending?.view ?? null });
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
      send(res, "chatmode", chatMode()); send(res, "proposal", proposalNews()); // a page that was away (reconnect) is told the chat's mode and the edit that waits, as they are now
      ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n"); }, 20_000);
      ping.unref?.();
      return;
    }
    if (req.method === "GET" && path === "/api/frame") {
      const t = Number(url.searchParams.get("t") ?? 0), scale = Number(url.searchParams.get("scale") ?? 0.5);
      if (!Number.isFinite(t) || !Number.isFinite(scale)) throw new EditError("t and scale must be numbers", "bad_request");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const rv = url.searchParams.get("revision"), revision = rv === null ? undefined : Number(rv); // a kept state, for the activity's comparison
      if (revision !== undefined && !(Number.isInteger(revision) && revision >= 0)) throw new EditError("revision must be a whole number >= 0", "bad_request");
      const light = url.searchParams.get("light") === "1"; // a drag's picture (frame.ts), not the exact one
      const r = await api.frameImage(root, Math.max(0, t), { scale: Math.min(1, Math.max(0.1, scale)), reuse: true, light, signal: gone.signal, revision });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store", "x-revision": String(r.revision) });
      res.end(r.data);
      // the page has its first picture: what the first Play waits for is loaded now, off its path (a failed try is made again by that Play, which reports it)
      if (!warmed) { warmed = true; api.warmPlay().catch(() => { warmed = false; }); }
      return;
    }
    if (req.method === "GET" && path === "/api/change") { // one history entry's change: read-only, from the history itself
      const stack = url.searchParams.get("stack"), revision = Number(url.searchParams.get("revision"));
      if ((stack !== "undo" && stack !== "redo") || !Number.isInteger(revision) || revision < 0) throw new EditError("stack must be undo or redo, revision a whole number >= 0", "bad_request");
      return json(res, 200, { ok: true, ...api.change(root, stack, revision) });
    }
    if (req.method === "GET" && path.startsWith("/api/thumb/")) {
      const a = asset(path.slice("/api/thumb/".length));
      const image = a.kind === "image", requested = Math.max(0, Number(url.searchParams.get("t")) || 0);
      const t = image ? 0 : requested;
      const alpha = a.alpha === true, facts = a.kind === "video" ? (a as Dict as VideoFacts) : undefined;
      const key = `${a.abs}|${fileStamp(a.abs)}|${t.toFixed(6)}`; // the file changing (relinked, or replaced in place) is a new picture
      if (!thumbs.has(key)) { if (thumbs.size > 500) thumbs.clear(); thumbs.set(key, thumbnail(a.abs, t, alpha, facts, a.fps, image ? a.stream_group : undefined).catch((e) => { thumbs.delete(key); throw e; })); }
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
      const a = asset(path.slice("/api/peaks/".length)), key = `${a.abs}|${fileStamp(a.abs)}`;
      if (!waves.has(key)) { if (waves.size > 100) waves.clear(); waves.set(key, peaks(a.abs, PEAK_RATE).catch((e) => { waves.delete(key); throw e; })); }
      return json(res, 200, { ok: true, rate: PEAK_RATE, peaks: await waves.get(key) });
    }
    if (req.method === "GET" && path.startsWith("/api/listen/")) { // a moment's sound to audition: the range [s, e) of the asset's first audio stream as 16-bit WAV
      const a = asset(path.slice("/api/listen/".length)), s = Number(url.searchParams.get("s")), e = Number(url.searchParams.get("e"));
      if (!(s >= 0 && e > s && e - s <= LISTEN_MAX)) throw new EditError(`s and e must be source seconds, 0 <= s < e, at most ${LISTEN_MAX} s apart`, "bad_request");
      if (a.kind !== "audio" && a.has_audio !== true) throw new EditError("this asset has no sound", "no_audio");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const r = await run("ffmpeg", ["-v", "error", "-nostdin", "-ss", String(s), "-t", String(e - s), ...inp(a.abs), "-map", "0:a:0", "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"],
        { binary: true, maxBuffer: 1 << 26, signal: gone.signal });
      if (r.status !== 0) throw new EditError(`cannot read the sound: ${r.stderr.trim().split("\n").pop()}`, "decode_failed");
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
      return res.end(r.stdout);
    }
    if (req.method === "GET" && path.startsWith("/api/library/")) { // a look, effect, transition or text preset as a still (library.ts)
      const [kind, name, ...rest] = path.slice("/api/library/".length).split("/");
      if (rest.length) throw new EditError(`no library item ${path}`, "not_found");
      return sendFile(req, res, await libraryStill(p, kind, name));
    }
    if (req.method === "GET" && path === "/api/chat/preview") { // a picture of the waiting batch (proposalFrame)
      const f = await proposalFrame(url.searchParams.get("id"), Number(url.searchParams.get("alt")), Number(url.searchParams.get("t")));
      if ("error" in f) return json(res, 422, { ok: false, error: { code: "no_preview", message: f.error } });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
      return res.end(f.data);
    }
    if (req.method === "GET" && path === "/api/chat") return json(res, 200, { ok: true, ...chatEngine(), session: chat.session ?? null, cli: chat.cli ?? null, ...chatMode(), proposal: pending?.view ?? null, proposal_seq: proposalSeq });
    if (req.method === "GET" && path.startsWith("/media/")) return sendFile(req, res, asset(path.slice("/media/".length)).abs);
    if (req.method === "GET" && path.startsWith("/files/")) return sendFile(req, res, servedFile(path.slice("/files/".length)));
    if (req.method === "GET" && path.startsWith("/api/play/")) return playStream(req, res, path.slice("/api/play/".length));
    if (req.method === "GET" && path === "/api/storage") return json(res, 200, { ok: true, ...api.cache.info(root) }); // what the project and the user cache hold; reads only
    if (req.method === "GET" && path === "/api/jobs") return json(res, 200, { ok: true, jobs: runner.list() }); // a page that reconnects catches up on what it missed
    if (req.method === "GET" && path.startsWith("/api/jobs/")) {
      const m = runner.get(path.slice("/api/jobs/".length));
      return m ? json(res, 200, { ok: true, ...m.record }) : json(res, 404, { ok: false, error: { code: "not_found", message: "no such job" } });
    }

    if (req.method === "POST") {
      const gone = new AbortController(); // the response closes once it is sent or the client goes away; only the second finds work still waiting
      res.on("close", () => gone.abort());
      const body = await readJson(req);
      const rev = body.revision; // as sent: no revision is missing_revision, and anything but a whole number >= 0 is bad_revision that echoes it
      // the page is one person at one browser: its author is the server's own constant, whatever the request body says
      if (path === "/api/ops") return json(res, 200, await api.apply(root, body.ops, { revision: rev, label: body.label, author: UI_AUTHOR, signal: gone.signal }));
      if (path === "/api/undo") return json(res, 200, { ok: true, ...api.undo(root, body.steps ?? 1, rev, UI_AUTHOR) }); // steps: the history panel undoes back to an entry
      if (path === "/api/redo") return json(res, 200, { ok: true, ...api.redo(root, body.steps ?? 1, rev, UI_AUTHOR) });
      if (path === "/api/chat") return json(res, 200, { ok: true, ...(await startChat(body.message, body.cli, body.review, body.scope, body.frame)) });
      if (path === "/api/chat/proposal") return proposal(body, res, gone.signal); // answered later: settle
      if (path === "/api/chat/audition") return json(res, 200, { ok: true, ...audition(body) });
      if (path === "/api/chat/approve") return json(res, 200, { ok: true, ...(await answer(body.id, true, body.alt)) });
      if (path === "/api/chat/reject") return json(res, 200, { ok: true, ...(await answer(body.id, false)) });
      if (path === "/api/chat/review") {
        if (typeof body.on !== "boolean") throw new EditError("review takes {on: true|false}", "bad_request");
        if (chat.ctl || starting) throw new EditError("the agent is answering: its run keeps the mode it started with", "busy", "change it when the run has ended, or stop it");
        if (chat.review !== body.on) { chat.review = body.on; modeSeq++; broadcast("chatmode", chatMode()); }
        return json(res, 200, { ok: true, ...chatMode() });
      }
      if (path === "/api/chat/stop") { chat.ctl?.abort(); return json(res, 200, { ok: true, stopping: !!chat.ctl }); }
      if (path === "/api/chat/reset") { if (chat.ctl || starting) throw new EditError("the agent is still answering", "busy", "stop it first"); chat.session = undefined; return json(res, 200, { ok: true }); }
      if (path === "/api/transcript") return json(res, 200, { ok: true, ...(await transcript(body.asset, gone.signal)) });
      if (path === "/api/review") return json(res, 200, { ok: true, revision: p.load().revision, ...(await api.review(root, { signal: gone.signal })) });
      if (path === "/api/layout") { // the inspector's Placement: a suggestion for the selected text, applied by the page as one ops batch at its revision
        const r = await api.suggestLayout(root, { ids: Array.isArray(body.ids) ? body.ids.map(String) : undefined, protect: Array.isArray(body.protect) ? body.protect as any : undefined, preview: body.preview === true, out: join(cacheDir, "layout"), signal: gone.signal });
        return json(res, 200, { ok: true, ...r, ...(r.previews && { previews: r.previews.map((x) => ({ ...x, url: fileUrl(x.image) })) }) });
      }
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
      if (path === "/api/prepare") return json(res, 200, { ok: true, ...prepare(consentOf(body.allow_download)) });
      // the Media tab's folder and Drive import: the plan (writes nothing), then the import of the files the person kept, as a job
      if (path === "/api/import/plan") return json(res, 200, { ok: true, ...(await api.importPlan(root, { ...importSource(body), signal: gone.signal })) });
      if (path === "/api/import") return json(res, 200, { ok: true, ...importJob(body) });
      if (path === "/api/package") return json(res, 200, { ok: true, ...packageJob(body) });
      if (path === "/api/moments/index") return json(res, 200, { ok: true, ...momentsJob(body) });
      if (path === "/api/moments/find") return json(res, 200, { ok: true, ...api.moments.find(root, { query: str(body.query), tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined, asset: str(body.asset), includeExcluded: body.include_excluded === true, limit: typeof body.limit === "number" ? body.limit : 60 }) });
      if (path === "/api/storage/clean") return json(res, 200, { ok: true, ...api.cache.prune(root, { dryRun: body.dry_run === true }) }); // generated files nothing uses now; never user data or a held file
    }
    json(res, 404, { ok: false, error: { code: "not_found", message: `${req.method} ${path}` } });
  }

  /** play=true: draft of [start,end) into previews/ui/ (cached per revision, range and the versions of the files it plays) for the viewer; else a normal render into renders/. */
  function render(body: Dict) {
    const kind = body.play ? "play" : "export";
    let start = Number(body.start ?? 0), end = body.end === undefined ? undefined : Number(body.end);
    let out: string | undefined, snapshot: Timeline | undefined;
    if (body.play) {
      const saved = p.load();
      snapshot = structuredClone(saved); // the render draws this one: its name and its pictures are of the same revision whatever commits meanwhile
      const tl = resolveTimeline(saved), fps = tl.settings.fps, duration = totalDuration(tl);
      if (!Number.isFinite(start) || start < 0 || (end !== undefined && (!Number.isFinite(end) || end <= start)))
        throw new EditError("play range must have a finite non-negative start and an end after start", "bad_value");
      const first = Math.round(start * fps), last = Math.round(Math.min(end ?? duration, duration) * fps);
      if (last <= first) throw new EditError("play range contains no frames", "empty", "choose a range of at least one frame inside the timeline");
      start = first / fps; end = last / fps;
      out = join(cacheDir, playName(p, saved, first, last, body.quick === true));
    }
    if (!body.play && body.format !== undefined) { // the export dialog names a format; the file goes in renders/ under the project's name, never a path from the page
      if (!RENDER_EXTS.includes(body.format)) throw new EditError(`unknown export format ${JSON.stringify(body.format)}`, "bad_value", `one of ${RENDER_EXTS.join(" ")}`);
      out = p.defaultOutput(body.format, body.draft ? "draft" : "");
    }
    if (body.play) dropLeft(playing.get(out!)?.id); // a Play of another range or revision: the one every reader left is not kept running beside it
    if (body.play && existsSync(out!)) {
      const now = new Date(); utimesSync(out!, now, now);
      const job = runner.recordDone(kind, { result: { output: out }, url: fileUrl(out!) });
      broadcast("job", job);
      return job;
    }
    const live = body.play ? playing.get(out!) : undefined;
    if (live && !runner.get(live.id)?.ctl.signal.aborted) { // same range already rendering: share that job (joined: not the caller's own), unless it is being cancelled
      const s = streams.get(live.id);
      if (s && s.readers === 0) { s.left = false; unread(live.id, s, PLAY_UNOPENED_MS); } // asked again after its readers left: the page that asked has as long to open it as a new one
      return { ...live, joined: true };
    }
    // api.render writes to a .part-<pid>- file and renames to `out` only when complete, so the cache check above never serves a half-written file
    let last = 0;
    const quick = body.play && body.quick === true, stream: Stream = { readers: 0 };
    const managed = runner.start({
      kind,
      run: (progress, signal) => api.render(root, {
        out, start, end, timeline: snapshot, draft: !!body.draft || !!body.play, sheet: !body.play, workers: body.play ? 1 : undefined, signal,
        ...(body.play ? (quick ? { scale: 0.25, preview: true, onPart: (f: string) => { stream.part = f; } } : {}) : { codec: body.codec, quality: body.quality, subtitles: body.subtitles === true }),
        progress,
      }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output ?? out); j.sheet_url = r.contact_sheet ? fileUrl(r.contact_sheet) : undefined; broadcast("job", j); },
      onError: (j) => { if (!body.play && out) p.releaseOutput(out); broadcast("job", j); }, // an export that wrote nothing gives back the name it reserved
      onFinally: (j) => { if (out && playing.get(out) === j) playing.delete(out); clearTimeout(stream.timer); streams.delete(j.id); },
    });
    if (quick) { streams.set(managed.record.id, stream); managed.record.stream = "/api/play/" + managed.record.id; unread(managed.record.id, stream, PLAY_UNOPENED_MS); }
    if (body.play) playing.set(out!, managed.record);
    return managed.record;
  }

  /** A quick Play's video while it is rendered: the fragmented MP4 as the encoder writes it, then the rest once the job is done (the committed file is
   *  the same one, renamed, so the open handle reads on). A failed or cancelled job ends the response early. A finished job is its file. When the last
   *  page reading a running job goes away (a Stop, a seek, a closed tab) and none comes back within PLAY_LEFT_MS, the job is cancelled; a Play asked
   *  again for the same range and revision within it joins the job and reads it from its start. */
  async function playStream(req: IncomingMessage, res: ServerResponse, id: string) {
    const m = runner.get(id), s = streams.get(id);
    if (!m || m.record.kind !== "play") throw new EditError("no such play job", "not_found");
    if (!s) { // over: its file, or its error
      if (m.record.status !== "done") throw new EditError(`the play job ${m.record.status}`, "not_found");
      return sendFile(req, res, (m.record.result as Dict).output);
    }
    s.readers++; s.left = false;
    const gone = new AbortController();
    res.once("close", () => {
      gone.abort();
      if (--s.readers === 0) { s.left = true; unread(id, s, PLAY_LEFT_MS); }
    });
    // each wait removes its abort listener when it ends: a long read polls every 40 ms and holds none per poll
    const wait = () => new Promise<void>((ok) => { const end = () => { clearTimeout(t); gone.signal.removeEventListener("abort", end); ok(); }, t = setTimeout(end, 40); gone.signal.addEventListener("abort", end, { once: true }); });
    // the part file, once it exists. A job that finished first (its part renamed to the cached file, even between the check and the open) serves that file: the same bytes
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    while (!fh) {
      if (gone.signal.aborted) return void res.destroy();
      if (m.record.status === "done") return sendFile(req, res, (m.record.result as Dict).output);
      if (m.record.status !== "running") return void res.destroy();
      if (s.part) fh = await open(s.part, "r").catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
      if (!fh) await wait();
    }
    try {
      res.writeHead(200, { "content-type": "video/mp4", "cache-control": "no-store", "content-security-policy": "sandbox; frame-ancestors 'none'" });
      const buf = Buffer.alloc(1 << 18);
      for (let pos = 0; !gone.signal.aborted;) {
        const over = m.record.status !== "running"; // read before the bytes: every byte written before the job ended is read below
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        // a full socket: wait for it to drain, or for the page to go (gone: also when it went before this wait began, so the handle is always closed below)
        if (bytesRead > 0) { pos += bytesRead; if (!res.write(buf.subarray(0, bytesRead)) && !gone.signal.aborted) await new Promise<void>((ok) => { const go = () => { res.off("drain", go); gone.signal.removeEventListener("abort", go); ok(); }; res.on("drain", go); gone.signal.addEventListener("abort", go); }); continue; }
        if (over) { if (m.record.status === "done") res.end(); else res.destroy(); return; }
        await wait();
      }
    } finally { await fh.close(); }
  }

  /** the page's download consent: the names of the models its dialog showed (each was clicked through), or none. Only those may be fetched: a missing model
   *  the dialog did not name (the project changed since) is model_not_cached again, and asks anew */
  function consentOf(v: unknown): string[] {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((m) => typeof m === "string" && m.length > 0 && m.length < 100)) throw new EditError("allow_download names the models the person agreed to download (a list of names)", "bad_request");
    return v;
  }

  /** what the page asks to import: paths (a list of strings) or drive (a link, with allow_network: true, the person's tick for reading Drive) */
  function importSource(body: Dict) {
    if (body.paths !== undefined && (!Array.isArray(body.paths) || !body.paths.every((x: unknown) => typeof x === "string"))) throw new EditError("paths must be a list of file or folder paths", "bad_request");
    if (body.drive !== undefined && typeof body.drive !== "string") throw new EditError("drive must be a Google Drive folder link", "bad_request");
    if (body.allow_network !== undefined && typeof body.allow_network !== "boolean") throw new EditError("allow_network must be true or false", "bad_request");
    return { paths: body.paths as string[] | undefined, drive: body.drive as string | undefined, allowNetwork: body.allow_network === true };
  }
  /** the planned import as a job: one at a time (a second asks again once it ends) */
  function importJob(body: Dict) {
    const src = importSource(body);
    if (body.select !== undefined && (!Array.isArray(body.select) || !body.select.every((x: unknown) => typeof x === "string"))) throw new EditError("select must be a list of names from the plan", "bad_request");
    if (importing) throw new EditError("an import is already running", "busy", "wait for it to end, or cancel it in the task center");
    requireRevision(body.revision);
    let last = 0;
    const managed = runner.start({
      kind: "import",
      run: (progress, signal) => api.importFiles(root, { ...src, select: body.select, copy: body.copy === true, revision: body.revision, author: UI_AUTHOR, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => { importing = null; broadcast("job", j); },
    });
    importing = managed.record;
    return managed.record;
  }

  /** the export dialog's portable copy, as a job: a new folder in renders/ named after the project (the page names no path), at the revision the page shows */
  function packageJob(body: Dict) {
    requireRevision(body.revision);
    p.checkRevision(body.revision, p.load().revision);
    const name = safeName(String(p.load().name ?? "")) || "project", d = new Date(), pad = (n: number) => String(n).padStart(2, "0");
    const stem = join(ensureDir(root, join(root, "renders")), `${name}-portable-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`);
    let out = stem;
    for (let n = 2; lexists(out); n++) out = `${stem}-${n}`;
    let last = 0;
    const managed = runner.start({
      kind: "package",
      run: (progress, signal) => api.packageProject(root, { out, revision: body.revision, includeUnused: body.include_unused === true, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => broadcast("job", j),
    });
    return managed.record;
  }

  /** the moment catalog of the project's media, as a job: one at a time (a second request joins it); it measures only files not indexed at their version, at a low priority */
  function momentsJob(body: Dict) {
    if (indexing) return { ...indexing, joined: true };
    let last = 0;
    const managed = runner.start({
      kind: "moments",
      run: (progress, signal) => api.moments.index(root, { words: body.words === true, subjects: body.subjects === true, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => { indexing = null; broadcast("job", j); },
    });
    indexing = managed.record;
    return managed.record;
  }

  /** compute mattes / vision analyses and apply the pending vision requests (the slow step not_prepared asks for) */
  function prepare(allowDownload: string[]) {
    if (preparing) return { ...preparing, joined: true }; // one prepare at a time: a second request joins it, and is told it does not own it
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
    const scratch = scratchDir(root, "upload"), part = join(scratch, "part");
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

  /** The words of an asset's sound (media seconds), kept in previews/ui/transcripts per file version: whisper takes a while, the page asks again on every open. */
  async function transcript(id: unknown, signal: AbortSignal) {
    if (typeof id !== "string") throw new EditError("transcript takes {asset: id}", "bad_request");
    const a = asset(id);
    const file = join(cacheDir, "transcripts", transcriptName(a.abs));
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    const r = await api.analyze.transcribe(a.abs, undefined, undefined, undefined, undefined, signal);
    const out = { language: r.language, words: r.words };
    ensureDir(root, join(cacheDir, "transcripts"));
    writeFile(file, JSON.stringify(out), root);
    capPreviews(p, file);
    return out;
  }

  /** A review-mode run's batch (its MCP server's apply_ops, POST /api/chat/proposal with the run's token): checked as a dry run on the revision the agent read, shown
   *  to every page ("proposal"), and answered when the person approves or rejects it, or it expires: the project changed meanwhile, the run stopped or ended, the
   *  agent's call went away or the editor closed. Nothing is applied but on approval; waiting holds no lock.
   *  alternatives: 2 to MAX_ALTS labelled batches on the same revision instead of ops: each is checked and shown with its change, validation and pictures; the person
   *  chooses one (it applies as one undoable batch) and the others are dropped: they exist only here, in memory. A batch that fails its check (invalid, out of scope) fails the call. */
  async function proposal(body: Dict, res: ServerResponse, signal: AbortSignal) {
    const token = typeof body.token === "string" ? Buffer.from(body.token) : Buffer.alloc(0), mine = Buffer.from(chat.token ?? "");
    if (!chat.token || token.length !== mine.length || !timingSafeEqual(token, mine)) throw new EditError("no chat run in review mode sent this", "forbidden", "only the review-mode chat run's MCP server proposes edits");
    if (pending) throw new EditError("an edit is already waiting for review", "busy", "wait for the person's answer to it");
    const list = alternativesOf(body), allowInvalid = body.allow_invalid === true, scope = chat.scope, alts: Alt[] = [], shown: Dict[] = [];
    for (const [k, a] of list.entries()) {
      let r: Awaited<ReturnType<typeof api.propose>>;
      try {
        r = await api.propose(root, a.ops, { revision: body.revision, author: body.author, allowInvalid, signal, scope });
        // choosing an alternative applies it as one undo step: one that changes nothing would apply none, and looks like a choice that did something
        const bare = (tl: Dict) => JSON.stringify({ ...tl, revision: 0 });
        if (list.length > 1 && bare(r.states.before) === bare(r.states.next)) throw new EditError("it changes nothing", "bad_request", "send only alternatives that each change the timeline; keeping it as it is is the person's Reject all");
      }
      catch (e: any) { if (list.length > 1 && e instanceof EditError) e.message = `alternative ${k + 1} (${a.label}): ${e.message}`; throw e; }
      const { expect, states, ...view } = r, at = view.changes.find((c) => c.t !== undefined)?.t ?? 0;
      alts.push({ label: a.label, ops: a.ops, expect, before: states.before, next: states.next, frames: new Map(), stamps: { before: timelineStamps(p, states.before), next: timelineStamps(p, states.next) }, takes: new Map() });
      shown.push({ label: a.label, ops: a.ops, at, ...view });
    }
    if (!chat.token || !mine.equals(Buffer.from(chat.token)) || signal.aborted) throw new EditError("the chat run ended before its edit was shown", "aborted", "nothing was changed");
    if (pending) throw new EditError("an edit is already waiting for review", "busy", "wait for the person's answer to it");
    p.checkRevision(body.revision as number, p.load().revision); // saved while it was checked: the live-sync poll may already have passed that revision
    const id = randomBytes(8).toString("hex"), view = { id, author: body.author, revision: body.revision, ...(scope ? { scope } : {}), alternatives: shown };
    pending = { id, alts, revision: body.revision, author: body.author, allowInvalid, scope, view, res, applying: false };
    res.on("close", () => { if (pending?.id === id) expire("the agent stopped waiting for the review"); });
    proposalSeq++; broadcast("proposal", proposalNews());
  }
  /** the batches a proposal offers: {ops} is one, {alternatives: [{label, ops}]} 2 to MAX_ALTS */
  function alternativesOf(body: Dict): { label: string; ops: Dict[] }[] {
    if (body.alternatives === undefined) {
      if (!Array.isArray(body.ops)) throw new EditError("ops must be an array of op objects", "bad_request");
      return [{ label: "", ops: body.ops as Dict[] }];
    }
    const a = body.alternatives, hint = `alternatives is a list of 2 to ${MAX_ALTS} {label, ops} on the same revision, sent instead of ops`;
    if (body.ops !== undefined) throw new EditError("send ops or alternatives, not both", "bad_request", hint);
    if (!Array.isArray(a) || a.length < 2 || a.length > MAX_ALTS) throw new EditError(`alternatives must list 2 to ${MAX_ALTS} batches`, "bad_request", hint);
    return a.map((x: unknown, k: number) => {
      const o = x as Dict;
      if (!o || typeof o !== "object" || typeof o.label !== "string" || !o.label.trim() || o.label.length > 80 || !Array.isArray(o.ops) || Object.keys(o).some((key) => key !== "label" && key !== "ops"))
        throw new EditError(`alternative ${k + 1} must be {label: 1 to 80 characters, ops: [...]}`, "bad_request", hint);
      return { label: o.label.trim(), ops: o.ops as Dict[] };
    });
  }
  /** a picture of the waiting batch: alternative k's result (k -1: the project as it is) at t, drawn once per time and kept while it waits */
  function proposalFrame(id: string | null, k: number, t: number) {
    if (!pending || pending.id !== id) throw new EditError("that edit is no longer waiting for review", "not_found");
    const a = pending.alts[k < 0 ? 0 : k];
    if (!a || !Number.isInteger(k) || k < -1 || !Number.isFinite(t)) throw new EditError("alt must be -1 (before) or an alternative's index, t a number", "bad_request");
    const key = `${k}|${t.toFixed(3)}`;
    if (!a.frames.has(key)) {
      if (a.frames.size >= 16) a.frames.clear();
      a.frames.set(key, api.stateFrame(root, k < 0 ? a.before : a.next, t, PROPOSAL_SCALE));
    }
    return a.frames.get(key)!;
  }
  /** A whole version to watch and hear: alternative k's result (k -1: the project as it is), or a stretch of it, drawn as a preview .mp4 in previews/chat (the quick Play's
   *  quarter-size picture and unnormalized sound) with its length, loudness and output QA. A version has its own length: the stretch is the version's own range, not the
   *  other's. One at a time (it takes the CPU the viewer's pictures need: a new one cancels the running one); a take is kept while its edit waits, so watching it again
   *  is free, and ends with the edit: answered, expired, or the editor closed. The files the version plays must be as they were when it was shown (a file changed meanwhile is a
   *  conflict, also when it changes during the render: that take is dropped). */
  function audition(body: Dict) {
    const w = pending;
    if (!w || w.id !== body.id || w.applying) throw new EditError("that edit is no longer waiting for review", "not_found");
    const k = body.alt, a = Number.isInteger(k) && k >= -1 ? w.alts[k < 0 ? 0 : k] : undefined;
    if (!a) throw new EditError("alt must be -1 (the project as it is) or an alternative's index", "bad_request");
    const tl = k < 0 ? a.before : a.next, stamp = k < 0 ? a.stamps.before : a.stamps.next, fps = resolveTimeline(structuredClone(tl)).settings.fps, T = totalDuration(resolveTimeline(structuredClone(tl)));
    const first = Math.round(Number(body.start ?? 0) * fps), last = Math.round(Math.min(body.end === undefined ? T : Number(body.end), T) * fps);
    if (!Number.isFinite(first) || !Number.isFinite(last) || first < 0 || last <= first) throw new EditError(`no frames to watch in that stretch: this version runs 0-${+T.toFixed(3)} s`, "empty", "choose a start inside the version and an end after it");
    const drift = () => { if (timelineStamps(p, tl) !== stamp) throw new EditError("a file this version plays changed since the options were shown; nothing was rendered", "conflict", "ask for the options again so they are judged as they are now"); };
    drift();
    const key = `${k}|${first}|${last}`, out = join(root, "previews", "chat", `audition-${w.id}-${k < 0 ? "now" : k}-${first}-${last}.mp4`);
    for (const m of runner.list()) if (m.kind === "audition" && m.status === "running") runner.cancel(m.id, "another version is being watched"); // also when a kept take answers: the version left behind is not drawn for nobody
    const kept = a.takes.get(key);
    if (kept && existsSync(kept)) { const job = runner.recordDone("audition", { result: { ...JSON.parse(readFileSync(kept + ".json", "utf8")), output: kept }, url: fileUrl(kept), proposal: w.id, alt: k }); broadcast("job", job); return job; }
    ensureDir(root, join(root, "previews", "chat"));
    let last200 = 0;
    const managed = runner.start({
      kind: "audition", extra: { proposal: w.id, alt: k },
      run: async (progress, signal) => {
        const r = await api.stateRender(root, tl, { out, start: first / fps, end: last / fps, signal, progress });
        if (pending !== w || timelineStamps(p, tl) !== stamp) { rmSync(out, { force: true }); throw new EditError(pending !== w ? "the edit was answered while this version was drawn" : "a file this version plays changed while it was drawn; the take was dropped", pending !== w ? "aborted" : "conflict"); }
        writeFile(out + ".json", JSON.stringify({ range: r.range, duration: r.duration, has_audio: r.has_audio, loudness: r.loudness, qa: r.qa }), root);
        a.takes.set(key, out);
        return r;
      },
      onProgress: (j) => { const now = Date.now(); if (now - last200 > 200) { last200 = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output); broadcast("job", j); },
      onError: (j) => broadcast("job", j),
    });
    return managed.record;
  }
  /** the takes of the waiting edit are not kept past it: running ones are cancelled, files removed. A file that cannot be removed is reported on stderr, never thrown:
   *  the answer is already decided (an approved batch is committed) and both sides must hear it as it is */
  function dropTakes(w: NonNullable<typeof pending>) {
    for (const m of runner.list()) if (m.kind === "audition" && (m as Dict).proposal === w.id && m.status === "running") runner.cancel(m.id, "the edit was answered");
    for (const a of w.alts) for (const f of a.takes.values()) for (const g of [f, f + ".json"]) {
      try { rmSync(g, { force: true }); } catch (e: any) { notice(`a version kept for the answered edit could not be removed (${g}): ${e?.message ?? e}`); }
    }
  }
  /** answer the waiting batch and tell every page how it ended */
  function settle(status: number, body: Dict, end: Omit<Extract<ChatEvent, { kind: "review" }>, "kind" | "id">) {
    const w = pending!;
    pending = undefined;
    json(w.res, status, body);
    proposalSeq++; broadcast("proposal", proposalNews());
    broadcast("chat", { kind: "review", id: w.id, ...end } satisfies ChatEvent);
    dropTakes(w);
  }
  /** an approved batch being saved is not expired: its save answers it (applied, or failed with nothing written) */
  function expire(reason: string, code = "conflict") {
    if (!pending || pending.applying) return;
    const e = new EditError(`the edit was not applied: ${reason}`, code, "nothing was changed; read the project again and propose the batch anew if it still makes sense");
    settle(STATUS[code] ?? 422, { ok: false, error: errJson(e) }, { status: "expired", reason });
  }
  /** the person's answer to the batch with this id: only the one waiting, once. alt: the alternative chosen (needed when there are several); the others are dropped */
  async function answer(id: unknown, approve: boolean, alt?: unknown) {
    if (!pending || pending.id !== id || pending.applying) throw new EditError("that edit is no longer waiting for review", "conflict", "it was answered, or it expired: the chat says which");
    if (!approve) {
      const e = new EditError(`the person rejected the edit${pending.alts.length > 1 ? " and all its alternatives" : ""}; nothing was changed`, "rejected", "do not send it again unchanged: ask what they want instead");
      settle(409, { ok: false, error: errJson(e) }, { status: "rejected" });
      return { rejected: true };
    }
    const n = pending.alts.length, k = alt === undefined && n === 1 ? 0 : alt;
    if (!(Number.isInteger(k) && (k as number) >= 0 && (k as number) < n)) throw new EditError(`choose one of the ${n} alternatives (alt: 0 to ${n - 1})`, "bad_request");
    const w = pending, a = w.alts[k as number], chosen = n > 1 ? { chosen: { alternative: k as number, label: a.label } } : {};
    w.applying = true;
    try {
      const r = { ...(await api.apply(root, a.ops, { revision: w.revision, author: w.author, allowInvalid: w.allowInvalid, expect: a.expect, scope: w.scope })), ...chosen };
      settle(200, r, { status: "approved", revision: r.revision, ...(n > 1 ? { alternative: k as number, label: a.label } : {}) });
      return r;
    } catch (e: any) {
      w.applying = false;
      expire(e?.message ?? String(e), e instanceof EditError ? e.code : "internal");
      throw e;
    }
  }

  /** one message to the chat agent: its events go to every page as "chat"; the conversation goes on from the session it reports.
   *  review: the mode the sending page shows; a page that missed a change (another tab, a dropped stream) is refused, so no run starts in a mode the person did not see.
   *  scope: what this run's edits may change (changes.ts), enforced by its MCP server and on each proposal. frame: the picture the person points at, sent only with
   *  consent: true (else bad_request, nothing sent); it is the exact frame of the revision the page shows (a newer one is a conflict), written to previews/chat/. */
  async function startChat(message: unknown, cli: unknown = "claude", review?: unknown, scopeIn?: unknown, frameIn?: unknown) {
    if (typeof message !== "string" || !message.trim() || message.length > 20_000) throw new EditError("a chat message is text of 1 to 20000 characters", "bad_request");
    if (!isChatCli(cli)) throw new EditError(`unknown agent CLI ${JSON.stringify(cli)}`, "bad_request", `one of ${CHAT_CLIS.join(", ")}`);
    if (typeof review !== "boolean") throw new EditError("a chat message names the review mode the page shows (review: true|false)", "bad_request");
    const scope = parseScope(scopeIn), want = frameWanted(frameIn);
    if (chat.ctl || starting) throw new EditError("the agent is still answering", "busy", "wait for it, or stop it");
    if (review !== chat.review) throw new EditError(`review mode is ${chat.review ? "on" : "off"} now, not as this page showed it; nothing was sent`, "conflict", "the panel shows the current mode: check it and send again");
    let frame: FrameNote | undefined;
    if (want) {
      starting = true;
      try {
        const out = join(root, "previews", "chat", chatFrameName(want.revision, want.t, randomBytes(3).toString("hex")));
        ensureDir(root, join(root, "previews", "chat"));
        const n = await api.frameNote(root, want.revision, want.t, want.region, out);
        frame = { ...n, image: out, url: fileUrl(out) };
      } finally { starting = false; }
      if (chat.ctl) throw new EditError("the agent is still answering", "busy", "wait for it, or stop it");
      if (review !== chat.review) throw new EditError(`review mode is ${chat.review ? "on" : "off"} now, not as this page showed it; nothing was sent`, "conflict", "the panel shows the current mode: check it and send again");
    }
    if (chat.cli !== cli) { chat.session = undefined; chat.cli = cli; } // a conversation belongs to the CLI that holds it
    const ctl = new AbortController(), token = chat.review ? randomBytes(24).toString("hex") : undefined;
    const run = runChat(cli, root, frame ? `${message}\n\n${frameText(frame)}` : message, chat.session, (e) => {
      if ((e.kind === "session" || e.kind === "done") && e.session) chat.session = e.session;
      broadcast("chat", e);
    }, ctl.signal, token ? { url: `http://127.0.0.1:${(server.address() as any).port}/api/chat/proposal`, token } : undefined, scope); // throws missing_dependency before anything starts
    chat.ctl = ctl; chat.token = token; chat.scope = scope;
    ctl.signal.addEventListener("abort", () => expire("the chat was stopped", "aborted"), { once: true });
    broadcast("chat", { kind: "user", text: message, review: !!token, ...(scope ? { scope } : {}), ...(frame ? { frame } : {}) } satisfies ChatEvent);
    run.finally(() => { chat.ctl = undefined; chat.token = undefined; chat.scope = undefined; expire("the chat run ended", "aborted"); broadcast("chatmode", chatMode()); }); // a page whose stream came back mid-run was told busy on connect and never hears this run's done
    return { started: true, ...(frame ? { frame } : {}) };
  }

  /** the frame a message points at: {revision, t, region: [x, y, w, h] in 0..1, consent: true}; none: undefined */
  function frameWanted(v: unknown): { revision: number; t: number; region: [number, number, number, number] } | undefined {
    if (v === undefined || v === null) return undefined;
    const f = v as Dict, bad = (m: string) => new EditError(`frame ${m}`, "bad_request", "frame is {revision, t, region: [x, y, w, h] (0..1 of the picture), consent: true}");
    if (typeof f !== "object" || Array.isArray(f)) throw bad("must be an object");
    if (f.consent !== true) throw new EditError("the frame is shared with the agent only when the person agreed to it (consent: true); nothing was sent", "bad_request", "tick the box that shares the frame, or send without it");
    if (!Number.isInteger(f.revision) || f.revision < 0) throw bad("revision must be a whole number >= 0");
    if (typeof f.t !== "number" || !Number.isFinite(f.t) || f.t < 0) throw bad("t must be a number >= 0");
    const r = f.region;
    if (!Array.isArray(r) || r.length !== 4 || !r.every((x) => typeof x === "number" && Number.isFinite(x)) || r[0] < 0 || r[1] < 0 || !(r[2] > 0) || !(r[3] > 0) || r[0] + r[2] > 1 + 1e-9 || r[1] + r[3] > 1 + 1e-9)
      throw bad("region must be [x, y, w, h] inside 0..1 with w, h > 0");
    return { revision: f.revision, t: f.t, region: r as [number, number, number, number] };
  }
  /** the frame as the agent reads it, after the message */
  const frameText = (f: FrameNote) => `[The person points at the frame at t=${f.t} s of revision ${f.revision} (image: ${f.image}; view it with view_image), region x=${f.region[0]}, y=${f.region[1]}, w=${f.region[2]}, h=${f.region[3]} (0..1 of the frame). `
    + (f.clips.length ? `Clips drawn there, top first: ${f.clips.map((c) => `${c.id} (${c.type} on ${c.track}, clip time ${c.clip_t} s${c.source_t === null ? "" : `, source time ${c.source_t} s`})`).join("; ")}.]` : "No clip is drawn there.]");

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
      try {
        const s = await state();
        if (s.revision !== lastRev) { lastRev = s.revision; broadcast("state", s); dropLeft(); } // a left Play shows a revision nobody will play again
        if (pending && s.revision !== pending.revision) expire(`the project changed (revision ${s.revision}) while the edit waited`);
      }
      catch (e: any) { broadcast("error", errJson(e)); }
    });
  });
  server.on("close", () => {
    unwatchFile(p.file);
    chat.ctl?.abort();
    expire("the editor closed", "aborted");
    runner.abortAll();
    for (const c of clients) c.end();
    clients.clear();
    void api.closeFrameCache(root);
    void stopProxyBuild();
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
const acceptsGzip = (h: string) => h.split(",").some((part) => {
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
  if (abs.includes(`${sep}previews${sep}`)) { holdFile(abs); res.once("close", () => releaseFile(abs)); } // a Play or a sheet the page shows: no cache cleanup removes it meanwhile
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

function thumbnail(abs: string, t: number, alpha: boolean, facts?: VideoFacts & { codec?: string }, fps?: number | null, group?: number): Promise<Buffer> {
  return limitThumb(async () => {
    const ss = seekArgs(t, facts, fps);
    const decoder = alphaDecoder(facts?.codec, alpha, abs);
    // rgba keeps a palette's transparency (a pal8 PNG keeps pal8 and drops its tRNS); yuvj420p keeps the JPEG of a 4:4:4 source (a PNG, a 4:4:4 video) small
    const filter = "scale=160:160:force_original_aspect_ratio=decrease," + (alpha ? "format=rgba" : "format=yuvj420p");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`thumbnail timed out for ${abs}`)), THUMB_TIMEOUT_MS);
    timer.unref?.();
    try {
      // an image composed from a stream group (a HEIC/AVIF tile grid or alpha pair, probe's stream_group) is read through a filter graph that names it, as FrameSource reads it
      const pick = Number.isInteger(group) ? ["-filter_complex", `[0:g:${group}]${filter}[o]`, "-map", "[o]"] : [...VIDEO_MAP, "-vf", filter];
      const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...ss.input, ...(decoder ? ["-c:v", decoder] : []), ...inp(abs), ...ss.output, "-frames:v", "1", ...pick, "-f", "image2pipe", "-c:v", alpha ? "png" : "mjpeg", "-"],
        { binary: true, maxBuffer: 4 << 20, signal: ctl.signal });
      if (r.status === 0 && r.stdout.length) return r.stdout;
      throw new Error(`thumbnail failed for ${abs}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ""}`);
    } finally { clearTimeout(timer); }
  });
}
