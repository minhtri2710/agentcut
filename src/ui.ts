// `agentcut ui`: local web UI (127.0.0.1 only) to watch and steer a project. Every edit goes through api.apply with the
// revision the page saw, so a stale page gets a "conflict" instead of overwriting an agent's work. Changes made by other
// processes (CLI/MCP) are picked up by polling project.json and pushed to the page over Server-Sent Events.
import { notice } from "./notice.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, linkSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unwatchFile, watchFile } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { fillerRuns, peaks } from "./analyze.ts";
import * as api from "./api.ts";
import { wordsFor } from "./moments.ts";
import { transcriptToken } from "./ops-words.ts";
import { inp, ON_CLOCK, soundInp, soundSeek, VIDEO_MAP } from "./ffinput.ts";
import { AUDIO_FORMATS, FORMATS, IMAGE_MIME, INTERCHANGE_FORMATS, PREVIEW_ENCODE, RENDER_EXTS } from "./formats.ts";
import { parseScope, parseSelection, type Scope, selectionNote } from "./changes.ts";
import { answeredBy, CHAT_CLIS, type ChatCli, chatEngine, type ChatEvent, defaultModel, type FrameNote, isChatCli, type ModelState, runChat } from "./chat.ts";
import { JobRunner, type JobRecord } from "./jobs.ts";
import { fileStamp, timelineStamps } from "./file-stamp.ts";
import { conversionStamp } from "./hdr-lut.ts";
import { holdFile, releaseFile } from "./holds.ts";
import { libraryStill } from "./library.ts";
import { sfxRequest, sfxWav } from "./sfx.ts";
import { playSessions } from "./play-session.ts";
import { chatFrameName } from "./preview-names.ts";
import { alphaDecoder, MEDIA_EXT, seekArgs } from "./media.ts";
import { voiceFacts } from "./vision.ts";
import { type Asset, EditError, PRESETS, refuseUnknown, resolve as resolveTimeline, totalDuration, type Dict, type Timeline, type VideoFacts } from "./model.ts";
import { own } from "./own.ts";
import { makeLimiter, run } from "./proc.ts";
import { Project, requireRevision, UI_AUTHOR } from "./project.ts";
import { PROXY_LONG_SIDE, stopProxyBuild } from "./proxy.ts";
import { copyFile, ensureDir, IN_USE_CODES, lexists, linkRefusal, isTempName, notWritable, osTemp, removeTemp, scratchDir, whileHeld, writeFileWhenFree } from "./safe-write.ts";
import { safeName } from "./ingest.ts";
import { fileURLToPath } from "node:url";
import { DEFINES } from "./ui-defines.ts";
import { fingerprint } from "./ui-fingerprint.ts";
import { note } from "./notes.ts";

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
const STATUS: Record<string, number> = { too_large: 413, conflict: 409, busy: 409, rejected: 409, bad_revision: 400, missing_revision: 400, forbidden: 403, not_found: 404, bad_json: 400, bad_request: 400 };
const PEAK_RATE = 50;
/** the longest stretch of a source's sound one listen request plays, seconds */
const LISTEN_MAX = 30;
/** a waiting batch offers at most MAX_ALTS alternatives; their pictures are drawn at PROPOSAL_SCALE */
const MAX_ALTS = 4, PROPOSAL_SCALE = 0.25;
const SERVED_DIRS = ["renders", "previews"]; // besides project assets, only outputs are served
/** what a file dropped on the page may be: the media import_media takes */
const UPLOAD_EXT = new Set([...MEDIA_EXT, ".json"]);
/** how long one search of the person's sounds goes on measuring before the page is told how far it got */
const SOUND_TURN_MS = 3_000;
const THUMB_CONCURRENCY = 4;
const THUMB_TIMEOUT_MS = 30_000;
const THUMB_PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="160" height="90" fill="#23252a"/><path d="M48 62l22-23 12 12 12-8 18 19z" fill="#535963"/></svg>';
const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const limitThumb = makeLimiter(THUMB_CONCURRENCY); // bursts of thumbnail requests (assets, dashboard projects) do not spawn unbounded ffmpeg processes
/** the page's heavy reads (waveforms, sheets, review, transcripts, layout): a burst, or another tab of the same editor, queues instead of decoding all at once */
const COMPUTE_CONCURRENCY = 2;
const limitCompute = makeLimiter(COMPUTE_CONCURRENCY);
/** how long an editor the dashboard opened goes unused (no request or page, no job, no chat run) before it stops */
const EDITOR_IDLE_MS = 30 * 60_000;
/** the projects of the editors open in this process: a proxy build (one per process) goes on while one of them uses its source */
const openProjects = new Set<Project>();
const usesFile = (p: Project, abs: string) => {
  try { return Object.values(p.load().assets).some((a) => !!a.path && p.abs(a.path) === abs); }
  catch { return false; } // a project that cannot be read holds no build back
};


/** The chat folders of the open editors: they hold a run's review token, so an exit or an interrupt removes them, which no close event does. */
const atExit = new Set<() => void>();
const onExit = () => { for (const f of atExit) f(); };
const onInterrupt = (sig: NodeJS.Signals) => {
  onExit();
  unhook();
  if (!process.listenerCount(sig)) try { process.kill(process.pid, sig); } catch { process.exit(129); } // nobody else handles it: end by the signal, as before (Windows cannot raise SIGHUP)
};
const unhook = () => { process.off("exit", onExit).off("SIGINT", onInterrupt).off("SIGTERM", onInterrupt).off("SIGHUP", onInterrupt); };
/** `remove` runs if this process ends before the returned release is called. */
function untilExit(remove: () => void) {
  if (!atExit.size) {
    process.on("exit", onExit).on("SIGINT", onInterrupt).on("SIGTERM", onInterrupt);
    // a closed terminal's hangup; not without a terminal on stdout: `nohup agentcut ui` ignores it, and a handler would undo that
    if (process.stdout.isTTY) process.on("SIGHUP", onInterrupt);
  }
  atExit.add(remove);
  return () => { atExit.delete(remove); if (!atExit.size) unhook(); };
}

/** idle: stop once unused for `ms`; `stopped` is told before the server closes, so its owner never hands out a closing editor */
export async function startUi(project: string | undefined, o: { port?: number; chatSetupMs?: number; soundTurnMs?: number; idle?: { ms: number; stopped: () => void } } = {}) {
  if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 0 && o.port <= 65535)) throw new EditError(`port must be a whole number from 0 to 65535, got ${JSON.stringify(o.port)}`, "bad_value", "e.g. 4810; 0 picks a free port");
  const p = api.openProject(project);
  const { PAGE, ASSETS } = await loadPage();
  const root = p.root;
  const clients = new Set<ServerResponse>();
  const runner = new JobRunner(() => rest());
  let warmed = false; // api.warmPlay ran
  let preparing: JobRecord | null = null; // the running prepare job: a second request joins it
  let importing: JobRecord | null = null; // the running folder import: one at a time
  let following: JobRecord | null = null; // the running follow of a surface: one at a time
  let indexing: { record: JobRecord; words: boolean; subjects: boolean; assets: string | undefined } | null = null; // the running moment index: a request it covers joins it
  let shorting: JobRecord | null = null; // the running make_shorts: one at a time
  const shortFolders = new Set<string>(); // the short projects this editor made: the only ones it opens
  const shortEditors = editorsOf(EDITOR_IDLE_MS, () => rest());
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const thumbs = new Map<string, Promise<Buffer>>();
  const waves = new Map<string, Promise<number[]>>();
  const cacheDir = join(root, "previews", "ui");
  const chat: { ctl?: AbortController; session?: string; cli?: ChatCli; model?: ModelState; review: boolean; token?: string; scope?: Scope } = { review: false }; // the chat panel's agent run (one at a time), the conversation it continues and the CLI that holds it; review: its edits wait for the person (off unless they turn it on), token: the review-mode run's, which its MCP server sends its batches with
  let scratch: { dir: string; release: () => void } | undefined; // the agent CLIs' private folder, outside the project: made for the first run, removed when the editor closes
  let running: Promise<void> | undefined, closed = false;
  function chatFolder() {
    if (scratch && existsSync(scratch.dir)) return scratch.dir;
    scratch?.release();
    newConversation(); // a CLI finds its conversation by the folder it runs in: a new folder starts a new one
    const dir = osTemp("chat");
    scratch = { dir, release: untilExit(() => {
      chat.ctl?.abort(); // Windows cannot remove a running process's folder
      try { whileHeld(() => rmSync(dir, { recursive: true, force: true }), Date.now() + 1000, IN_USE_CODES); } catch (e: any) { notice(`agentcut: could not remove ${dir} (${e.code ?? e.message})`); }
    }) };
    return dir;
  }
  /** the batch the review-mode run waits on (one at a time: its MCP call holds until it is answered); applying: approved, being saved */
  /** one choice of the waiting batch: its label, ops, the expect that binds its apply, and the states its previews draw (in memory only, never saved) */
  type Alt = { label: string; ops: Dict[]; expect: api.Expect; before: Timeline; next: Timeline; frames: Map<string, Promise<{ data: Buffer } | { error: string }>>; stamps: { before: string; next: string }; takes: Map<string, string>; held?: string };
  let pending: { id: string; alts: Alt[]; revision: number; author: string; why?: string; allowInvalid: boolean; scope?: Scope; only?: string[]; view: Dict; res: ServerResponse; applying: boolean } | undefined;
  let assetsKey: string | undefined;
  let assets: Record<string, Asset> | undefined;

  /** the chat's mode as every page shows it: review on or off, and whether a run goes on (from the message's acceptance to the run's end).
   *  seq rises with every change of either, so a page keeps the newest it heard of when an older answer arrives late; it starts at the clock, so a page
   *  that outlived an editor takes the next one's news */
  let modeSeq = Date.now();
  const chatMode = () => ({ review: chat.review, busy: !!chat.ctl, model: chat.model ?? null, seq: modeSeq });
  const modeChanged = () => { modeSeq++; broadcast("chatmode", chatMode()); };
  /** the next message starts a new conversation: no session to resume, and no model it was answered by */
  const newConversation = () => {
    chat.session = undefined;
    if (chat.model) { chat.model = undefined; modeChanged(); }
  };
  /** the waiting edit as every page shows it; seq counts its changes (shown, answered, expired) as modeSeq does the mode's */
  let proposalSeq = Date.now();
  const proposalNews = () => ({ seq: proposalSeq, proposal: pending?.view ?? null });
  const state = async (): Promise<Dict> => ({ ...(await api.info(root, "json")), history: p.history(), voice: voiceFacts() });
  const send = (res: ServerResponse, event: string, data: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const broadcast = (event: string, data: unknown) => { for (const c of clients) send(c, event, data); };
  const fileUrl = (abs: string) => "/files/" + relative(root, abs).split(sep).map(encodeURIComponent).join("/");
  const plays = playSessions({ p, runner, cacheDir, broadcast, fileUrl, sendFile });

  // Unused: no response open (a page's event stream, a waiting review, a media or play stream, an upload) and no request still worked on, no job, no chat run.
  // Jobs and chat runs start in a request and outlive it, so the time is set when a request, a job or a run ends, and dropped when a request arrives.
  let busy = 0, idleTimer: ReturnType<typeof setTimeout> | undefined;
  const rest = () => {
    clearTimeout(idleTimer);
    if (!o.idle || closed || busy || runner.hasRunning() || chat.ctl || shortEditors.count()) return;
    idleTimer = setTimeout(() => { o.idle!.stopped(); server.closeAllConnections?.(); server.close(); }, o.idle.ms);
    idleTimer.unref?.();
  };
  const server = serve(async (req, res) => {
    clearTimeout(idleTimer);
    busy += 2; // the response until it closes, and the handler until it returns: either may outlast the other
    const ended = () => { busy--; rest(); };
    res.once("close", ended);
    try { await route(req, res); }
    finally { ended(); }
  });

  async function route(req: IncomingMessage, res: ServerResponse) {
    const g = guard(req, res, server);
    if (!g) return;
    const { url, path } = g;
    if (req.method === "POST" && path === "/api/upload") return json(res, 200, { ok: true, path: await upload(req, url.searchParams.get("name")) });

    if (req.method === "GET" && (path === "/" || path.startsWith("/assets/"))) return page(req, res, path, PAGE, ASSETS);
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
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store", "x-revision": String(r.revision), ...(r.smooth_missing ? { "x-smooth-missing": "1" } : {}) });
      res.end(r.data);
      // the page has its first picture: what the first Play waits for is loaded now, off its path (a failed try is made again by that Play, which reports it)
      if (!warmed) { warmed = true; api.warmPlay().catch(() => { warmed = false; }); }
      return;
    }
    if (req.method === "GET" && path === "/api/match-picture") { // the region picker's picture: a clip's own, as match_color measures it (api.matchPicture)
      const id = url.searchParams.get("id") ?? "", t = Number(url.searchParams.get("t")), revision = Number(url.searchParams.get("revision"));
      if (!id || !Number.isFinite(t) || !Number.isInteger(revision) || revision < 0) throw new EditError("id, t and revision are needed", "bad_request");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const png = await limitThumb(() => api.matchPicture(root, { id, t, revision, signal: gone.signal }));
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      return res.end(png);
    }
    if (req.method === "GET" && path === "/api/change") { // one history entry's change: read-only, from the history itself
      const stack = url.searchParams.get("stack"), revision = Number(url.searchParams.get("revision"));
      if ((stack !== "undo" && stack !== "redo") || !Number.isInteger(revision) || revision < 0) throw new EditError("stack must be undo or redo, revision a whole number >= 0", "bad_request");
      return json(res, 200, { ok: true, ...(await api.change(root, stack, revision)) });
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
      const known = waves.get(key);
      if (known) return json(res, 200, { ok: true, rate: PEAK_RATE, peaks: await known });
      // not shared until it is done: the request that started a decode stops it when its page goes away, and another request starts its own
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const wave = await limitCompute(() => (gone.signal.throwIfAborted(), peaks(a.abs, PEAK_RATE, gone.signal)));
      if (waves.size > 100) waves.clear();
      waves.set(key, Promise.resolve(wave));
      return json(res, 200, { ok: true, rate: PEAK_RATE, peaks: wave });
    }
    if (req.method === "GET" && path.startsWith("/api/listen/")) { // sound to audition: ranges [s, e) of the asset's first audio stream, one after the other (a moment; a cut as it would sound), as 16-bit WAV
      const a = asset(path.slice("/api/listen/".length)), ends = url.searchParams.getAll("e").map(Number), ranges = url.searchParams.getAll("s").map((v, i) => [Number(v), ends[i] ?? NaN]);
      if (!(ranges.length && ranges.length === ends.length && ranges.every(([s, e]) => s >= 0 && e > s) && ranges.reduce((n, [s, e]) => n + e - s, 0) <= LISTEN_MAX))
        throw new EditError(`s and e must be source seconds, 0 <= s < e, in pairs, at most ${LISTEN_MAX} s altogether`, "bad_request");
      if (a.kind !== "audio" && a.has_audio !== true) throw new EditError("this asset has no sound", "no_audio");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      // each range on the file's clock and as long as asked (up to the file's end), so the ones after it start where they would. It is sought as the mix
      // seeks a feed (soundSeek), and atrim cuts the range out of what is read, the lead the clock put in included
      const end = Number(a.duration) > 0 ? Number(a.duration) : Infinity, from = ranges.map(([s]) => soundSeek(s));
      const each = ranges.map(([s, e], i) => { const k = from[i], len = Math.min(e, end) - k; return `[${i}:a:0]${ON_CLOCK}${len > 0 ? `,apad=whole_dur=${len.toFixed(6)}` : ""},atrim=start=${(s - k).toFixed(6)}:end=${(e - k).toFixed(6)},asetpts=N/SR/TB[r${i}]`; });
      const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...ranges.flatMap(([, e], i) => [...(from[i] ? ["-ss", String(from[i])] : []), "-t", String(e - from[i]), ...soundInp(a.abs)]),
        "-filter_complex", [...each, ranges.map((_, i) => `[r${i}]`).join("") + `concat=n=${ranges.length}:v=0:a=1`].join(";"), "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"],
        { binary: true, maxBuffer: 1 << 26, signal: gone.signal });
      if (r.status !== 0) throw new EditError(`cannot read the sound: ${r.stderr.trim().split("\n").pop()}`, "decode_failed");
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
      return res.end(r.stdout);
    }
    if (req.method === "GET" && path === "/api/sfx") { // a sound effect to hear before adding it: made in memory, nothing written
      const q = (k: string) => url.searchParams.get(k) ?? undefined, num = (k: string) => (q(k) === undefined ? undefined : Number(q(k)));
      const { kind, duration, variation, pitch } = sfxRequest({ kind: q("kind"), duration: q("duration"), variation: num("variation"), pitch: num("pitch") });
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
      return res.end(sfxWav(kind, duration, variation, pitch));
    }
    if (req.method === "GET" && path === "/api/sounds/audio") { // one of the person's catalogued sounds to hear, by id: no path is taken from the request
      const f = await api.sounds.byId(url.searchParams.get("id") ?? ""), gone = new AbortController();
      res.once("close", () => gone.abort());
      const r = await run("ffmpeg", ["-v", "error", "-nostdin", "-t", "60", ...inp(f.path), "-map", "0:a:0", "-vn", "-af", ON_CLOCK, "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"], { binary: true, maxBuffer: 1 << 26, signal: gone.signal });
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
    if (req.method === "GET" && path.startsWith("/api/play/")) return plays.stream(req, res, path.slice("/api/play/".length));
    if (req.method === "GET" && path === "/api/storage") return json(res, 200, { ok: true, ...(await api.cache.info(root)) }); // what the project and the user cache hold; reads only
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
      if (path === "/api/ops") return json(res, 200, await api.apply(root, body.ops, { revision: rev, label: body.label, author: UI_AUTHOR, why: body.why, signal: gone.signal, allowLargeDelete: true }));
      if (path === "/api/undo") return json(res, 200, { ok: true, ...(await api.undo(root, body.steps ?? 1, rev, UI_AUTHOR, gone.signal)) }); // steps: the history panel undoes back to an entry
      if (path === "/api/redo") return json(res, 200, { ok: true, ...(await api.redo(root, body.steps ?? 1, rev, UI_AUTHOR, gone.signal)) });
      if (path === "/api/chat") return json(res, 200, { ok: true, ...(await startChat(body.message, body.cli, body.review, body.scope, body.frame, gone.signal, body.selection)) });
      if (path === "/api/chat/proposal") return proposal(body, res, gone.signal); // answered later: settle
      if (path === "/api/chat/audition") return json(res, 200, { ok: true, ...audition(body) });
      if (path === "/api/chat/approve") return json(res, 200, { ok: true, ...(await answer(body.id, true, body.alt)) });
      if (path === "/api/chat/reject") return json(res, 200, { ok: true, ...(await answer(body.id, false)) });
      if (path === "/api/chat/review") {
        if (typeof body.on !== "boolean") throw new EditError("review takes {on: true|false}", "bad_request");
        if (chat.ctl) throw new EditError("the agent is answering: its run keeps the mode it started with", "busy", "change it when the run has ended, or stop it");
        if (chat.review !== body.on) { chat.review = body.on; modeChanged(); }
        return json(res, 200, { ok: true, ...chatMode() });
      }
      if (path === "/api/chat/stop") { chat.ctl?.abort(); return json(res, 200, { ok: true, stopping: !!chat.ctl }); }
      if (path === "/api/chat/reset") { if (chat.ctl) throw new EditError("the agent is still answering", "busy", "stop it first"); newConversation(); return json(res, 200, { ok: true }); }
      const compute = <T>(f: () => Promise<T>) => limitCompute(() => (gone.signal.throwIfAborted(), f())); // a request whose page went away while it queued does not start
      if (path === "/api/transcript") return json(res, 200, { ok: true, ...(await compute(() => transcript(body.asset, gone.signal))) });
      // the measured pauses: the page tells repeated takes apart with them (takes.ts)
      if (path === "/api/speech-runs") return json(res, 200, { ok: true, speech: await compute(() => speechRuns(body.asset, gone.signal)) });
      if (path === "/api/review") {
        const r = await compute(() => api.review(root, { loop: body.loop === true, signal: gone.signal }));
        return json(res, 200, { ok: true, ...r, ...("loop_points" in r && { loop_points: r.loop_points!.map((x) => ({ ...x, ...(x.image && { url: fileUrl(x.image) }) })) }) });
      }
      if (path === "/api/suggest-cuts") return json(res, 200, { ok: true, ...(await compute(() => api.suggestCuts(root, String(body.id ?? ""), {}, gone.signal))) }); // reads only (rough.tsx)
      if (path === "/api/zoom-suggest") return json(res, 200, { ok: true, ...(await compute(() => api.suggestZooms(root, String(body.id ?? ""), gone.signal))) }); // reads only
      if (path === "/api/ops-frame") { // the frame a batch would draw, before it is applied (zoom.tsx): nothing is saved
        const data = await compute(() => api.opsFrame(root, body.ops, Number(body.t), { revision: rev, signal: gone.signal }));
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
        return void res.end(data);
      }
      if (path === "/api/layout") { // the inspector's Placement: a suggestion for the selected text, applied by the page as one ops batch at its revision
        const r = await compute(() => api.suggestLayout(root, { ids: Array.isArray(body.ids) ? body.ids.map(String) : undefined, protect: Array.isArray(body.protect) ? body.protect as any : undefined, preview: body.preview === true, out: join(cacheDir, "layout"), signal: gone.signal }));
        return json(res, 200, { ok: true, ...r, ...(r.previews && { previews: r.previews.map((x) => ({ ...x, url: fileUrl(x.image) })) }) });
      }
      if (path === "/api/sheet") {
        refuseUnknown(Object.keys(body), ["count", "times", "every", "cols", "guides"], "sheet");
        const r = await compute(() => api.sheet(root, { ...body, out: join(cacheDir, `sheet-${Date.now()}.jpg`), signal: gone.signal }));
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
      if (path === "/api/render") return json(res, 200, { ok: true, ...(body.play ? plays.start(body) : render(body)) });
      if (path === "/api/handoff") {
        refuseUnknown(Object.keys(body), ["format", "bake", "dry_run"], "handoff");
        // what a baking export would write, at once; the export itself is a job
        if (body.dry_run === true) return json(res, 200, { ok: true, ...(await api.exportTimeline(root, { format: handoffFormat(body), bake: true, dryRun: true, signal: gone.signal })) });
        return json(res, 200, { ok: true, ...handoff(body) });
      }
      if (path === "/api/prepare") return json(res, 200, { ok: true, ...prepare(consentOf(body.allow_download)) });
      if (path === "/api/pin/start") {
        refuseUnknown(Object.keys(body), ["id", "tl"], "pin");
        return json(res, 200, { ok: true, ...(await api.pinStart(root, String(body.id), Number(body.tl) || 0)) });
      }
      if (path === "/api/follow") return json(res, 200, { ok: true, ...followJob(body) });
      // the Media tab's folder import: the plan (writes nothing), then the import of the files the person kept, as a job
      if (path === "/api/import/plan") return json(res, 200, { ok: true, ...(await api.importPlan(root, { paths: importPaths(body, []), signal: gone.signal })) });
      if (path === "/api/import") return json(res, 200, { ok: true, ...importJob(body) });
      if (path === "/api/package") return json(res, 200, { ok: true, ...packageJob(body) });
      if (path === "/api/moments/index") return json(res, 200, { ok: true, ...momentsJob(body) });
      if (path === "/api/speech") { // reads only (passages.tsx); picks are placed by /api/ops
        refuseUnknown(Object.keys(body), ["asset", "query", "from", "limit"], "speech");
        return json(res, 200, { ok: true, ...api.speech(root, { asset: str(body.asset), query: str(body.query), from: body.from, limit: body.limit }) });
      }
      if (path === "/api/shorts/suggest") {
        refuseUnknown(Object.keys(body), ["asset", "min", "max", "limit"], "suggest");
        return json(res, 200, { ok: true, ...api.shorts.suggest(root, { asset: str(body.asset), min: body.min, max: body.max, limit: body.limit }) });
      }
      if (path === "/api/shorts/make") return json(res, 200, { ok: true, ...shortsJob(body) });
      if (path === "/api/shorts/open") {
        if (typeof body.folder !== "string" || !shortFolders.has(body.folder) || !existsSync(join(body.folder, "project.json"))) { const why = note("short_not_here"); throw new EditError(why.message, "not_found", "open it with agentcut ui <folder>", undefined, { note: why }); }
        return json(res, 200, { ok: true, url: await shortEditors.open(body.folder) });
      }
      if (path === "/api/moments/find") return json(res, 200, { ok: true, ...api.moments.find(root, { query: str(body.query), tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined, asset: str(body.asset), includeExcluded: body.include_excluded === true, limit: typeof body.limit === "number" ? body.limit : 60 }) });
      if (path === "/api/sounds/folders") return json(res, 200, { ok: true, ...api.sounds.folders() });
      if (path === "/api/sounds/add") return json(res, 200, { ok: true, ...(await api.sounds.add(body.path)) });
      if (path === "/api/sounds/remove") return json(res, 200, { ok: true, ...(await api.sounds.remove(body.path)) });
      if (path === "/api/sounds/find") {
        refuseUnknown(Object.keys(body), ["query", "kind", "limit"], "sounds/find");
        return json(res, 200, { ok: true, ...(await api.sounds.find({ query: str(body.query), kind: str(body.kind), limit: body.limit, signal: gone.signal, budget_ms: o.soundTurnMs ?? SOUND_TURN_MS })) });
      }
      if (path === "/api/storage/clean") return json(res, 200, { ok: true, ...(await api.cache.prune(root, { area: body.area === undefined ? undefined : String(body.area), dryRun: body.dry_run === true })) }); // generated files nothing uses now (area shared: the user cache's LUTs and analyses); never user data or a held file
    }
    json(res, 404, { ok: false, error: { code: "not_found", message: `${req.method} ${path}` } });
  }

  /** an export: a normal render into renders/ */
  function render(body: Dict) {
    const start = Number(body.start ?? 0), end = body.end === undefined ? undefined : Number(body.end);
    let out: string | undefined;
    if (body.format !== undefined) { // the export dialog names a format; the file goes in renders/ under the project's name, never a path from the page
      if (!RENDER_EXTS.includes(body.format)) throw new EditError(`unknown export format ${JSON.stringify(body.format)}`, "bad_value", `one of ${RENDER_EXTS.join(" ")}`);
      out = p.defaultOutput(body.format, body.draft ? "draft" : "");
    }
    let last = 0;
    const managed = runner.start({
      kind: "export",
      run: (progress, signal) => api.render(root, { out, start, end, draft: !!body.draft, sheet: true, signal, codec: body.codec, quality: body.quality, subtitles: body.subtitles === true, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output ?? out); j.sheet_url = r.contact_sheet ? fileUrl(r.contact_sheet) : undefined; broadcast("job", j); },
      onError: (j) => { if (out) p.releaseOutput(out); broadcast("job", j); }, // an export that wrote nothing gives back the name it reserved
    });
    return managed.record;
  }

  function handoffFormat(body: Dict) {
    if (!own(INTERCHANGE_FORMATS, body.format)) throw new EditError(`unknown interchange format ${JSON.stringify(body.format)}`, "bad_format", `one of ${Object.keys(INTERCHANGE_FORMATS).join(" ")}`);
    return body.format as string;
  }
  /** a hand-off file into renders/ (export_timeline), with the media it bakes beside it: an export job like a render */
  function handoff(body: Dict) {
    const format = handoffFormat(body), out = p.defaultOutput(INTERCHANGE_FORMATS[format as keyof typeof INTERCHANGE_FORMATS].ext);
    let last = 0;
    return runner.start({
      kind: "export",
      run: (progress, signal) => api.exportTimeline(root, { format, out, bake: body.bake === true, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output); broadcast("job", j); },
      onError: (j) => { p.releaseOutput(out); broadcast("job", j); },
    }).record;
  }

  /** the page's download consent: the names of the models its dialog showed (each was clicked through), or none. Only those may be fetched: a missing model
   *  the dialog did not name (the project changed since) is model_not_cached again, and asks anew */
  function consentOf(v: unknown): string[] {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((m) => typeof m === "string" && m.length > 0 && m.length < 100)) throw new EditError("allow_download names the models the person agreed to download (a list of names)", "bad_request");
    return v;
  }

  /** what the page asks to import: paths, a list of strings; more: the other fields its request may carry */
  function importPaths(body: Dict, more: string[]): string[] {
    refuseUnknown(Object.keys(body), ["paths", ...more], "import");
    if (!Array.isArray(body.paths) || !body.paths.every((x: unknown) => typeof x === "string")) throw new EditError("paths must be a list of file or folder paths", "bad_request");
    return body.paths as string[];
  }
  /** the planned import as a job: one at a time (a second asks again once it ends) */
  function importJob(body: Dict) {
    const paths = importPaths(body, ["select", "copy", "revision"]);
    if (body.select !== undefined && (!Array.isArray(body.select) || !body.select.every((x: unknown) => typeof x === "string"))) throw new EditError("select must be a list of names from the plan", "bad_request");
    if (importing) throw new EditError("an import is already running", "busy", "wait for it to end, or cancel it in the task center");
    requireRevision(body.revision);
    let last = 0;
    const managed = runner.start({
      kind: "import",
      run: (progress, signal) => api.importFiles(root, { paths, select: body.select, copy: body.copy === true, revision: body.revision, author: UI_AUTHOR, signal, progress }),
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
    const out = newRender(`${safeName(String(p.load().name ?? "")) || "project"}-portable`);
    let last = 0;
    const managed = runner.start({
      kind: "package",
      run: (progress, signal) => api.packageProject(root, { out, revision: body.revision, includeUnused: body.include_unused === true, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => broadcast("job", j),
    });
    return managed.record;
  }

  /** a free path in renders/ for something the server names itself: the stem and the time */
  function newRender(stem: string) {
    const d = new Date(), pad = (n: number) => String(n).padStart(2, "0");
    const first = join(ensureDir(root, join(root, "renders")), `${stem}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`);
    let out = first;
    for (let n = 2; lexists(out); n++) out = `${first}-${n}`;
    return out;
  }

  /** the moment catalog of the project's media, as a job: one at a time; it measures only files not indexed at their version, at a low priority.
   *  A request the running one covers joins it; one that asks for more (speech, faces, other assets) is busy. */
  function momentsJob(body: Dict) {
    if (body.assets !== undefined && (!Array.isArray(body.assets) || !body.assets.every((x: unknown) => typeof x === "string"))) throw new EditError("assets must be a list of asset ids", "bad_request");
    const assets = body.assets as string[] | undefined, words = body.words === true, subjects = body.subjects === true;
    if (indexing) {
      if ((words && !indexing.words) || (subjects && !indexing.subjects) || (indexing.assets !== undefined && indexing.assets !== assets?.join())) throw new EditError("the media are being indexed", "busy", "wait for it to end, or cancel it in the task center");
      return { ...indexing.record, joined: true };
    }
    let last = 0;
    const managed = runner.start({
      kind: "moments",
      run: (progress, signal) => api.moments.index(root, { assets, words, subjects, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => { indexing = null; broadcast("job", j); },
    });
    indexing = { record: managed.record, words, subjects, assets: assets?.join() };
    return managed.record;
  }

  /** make_shorts as a job, into a new folder in renders/ (the page names no path). The answer says where, and the command that opens them all. */
  function shortsJob(body: Dict) {
    refuseUnknown(Object.keys(body), ["asset", "picks", "captions"], "shorts");
    if (!Array.isArray(body.picks) || !body.picks.length) throw new EditError("choose at least one stretch", "bad_request");
    if (shorting) { const why = note("shorts_busy"); throw new EditError(why.message, "busy", "wait for them, or cancel them in the task center", undefined, { note: why }); }
    const output = newRender("shorts");
    let last = 0;
    const managed = runner.start({
      kind: "shorts",
      run: (progress, signal) => api.shorts.make(root, { asset: str(body.asset), picks: body.picks, out: output, captions: str(body.captions), signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => {
        shorting = null;
        // a cancel keeps the finished ones: its error lists them
        for (const x of ((j.result as Dict)?.shorts ?? (j.error as Dict)?.shorts ?? []) as { folder: string }[]) shortFolders.add(x.folder);
        broadcast("job", j);
      },
    });
    shorting = managed.record;
    return { ...managed.record, output, command: `agentcut ui ${shellArg(output)}` };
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

  /** pin_to as a job that saves once (api.follow): its answer says what was followed and what was not */
  function followJob(body: Dict) {
    refuseUnknown(Object.keys(body), ["id", "target", "corners", "at", "revision", "allow_download"], "follow");
    requireRevision(body.revision);
    if (following) throw new EditError("a surface is already being followed", "busy", "wait for it to end, or cancel it in the task center");
    const allowDownload = consentOf(body.allow_download), request = { op: "pin_to", id: body.id, target: body.target, corners: body.corners, at: body.at };
    let last = 0;
    const managed = runner.start({
      kind: "follow",
      run: (progress, signal) => api.follow(root, request, { revision: body.revision, allowDownload, author: UI_AUTHOR, signal, progress }),
      onProgress: (j) => { const now = Date.now(); if (now - last > 200) { last = now; broadcast("job", j); } },
      onFinally: (j) => { following = null; broadcast("job", j); },
    });
    following = managed.record;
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

  /** The words of an asset's sound (media seconds), kept in .agentcut/cache per file version (moments.ts wordsFor): whisper takes a while, the page asks again on every open. */
  async function transcript(id: unknown, signal: AbortSignal) {
    if (typeof id !== "string") throw new EditError("transcript takes {asset: id}", "bad_request");
    const a = asset(id);
    const { language, words } = await wordsFor(p, a.abs, signal);
    return { language, words, transcript: transcriptToken(p.root, a.abs, words) }; // the token cut_words takes
  }

  async function speechRuns(id: unknown, signal: AbortSignal) {
    if (typeof id !== "string") throw new EditError("speech-runs takes {asset: id}", "bad_request");
    return (await fillerRuns(asset(id).abs, signal)).speech;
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
    const list = alternativesOf(body), allowInvalid = body.allow_invalid === true, scope = chat.scope, only = body.only as string[] | undefined, alts: Alt[] = [], shown: Dict[] = []; // only: api.propose checks its shape
    const held: string[] = []; // the media each checked batch made (api.propose): this edit's to remove, or nobody's if it is never shown
    try {
      for (const [k, a] of list.entries()) {
        let r: Awaited<ReturnType<typeof api.propose>>;
        try {
          r = await api.propose(root, a.ops, { revision: body.revision, author: body.author, why: body.why, allowInvalid, signal, scope, only });
          if (r.held) held.push(r.held);
          // choosing an alternative applies it as one undo step: one that changes nothing would apply none, and looks like a choice that did something
          const bare = (tl: Dict) => JSON.stringify({ ...tl, revision: 0 });
          if (list.length > 1 && bare(r.states.before) === bare(r.states.next)) throw new EditError("it changes nothing", "bad_request", "send only alternatives that each change the timeline; keeping it as it is is the person's Reject all");
        }
        catch (e: any) { if (list.length > 1 && e instanceof EditError) e.message = `alternative ${k + 1} (${a.label}): ${e.message}`; throw e; }
        const { expect, states, held: holds, ...view } = r, at = view.changes.find((c) => c.t !== undefined)?.t ?? 0;
        alts.push({ label: a.label, ops: a.ops, expect, before: states.before, next: states.next, frames: new Map(), stamps: { before: timelineStamps(p, states.before), next: timelineStamps(p, states.next) }, takes: new Map(), held: holds });
        shown.push({ label: a.label, ops: a.ops, at, ...view });
      }
      if (!chat.token || !mine.equals(Buffer.from(chat.token)) || signal.aborted) throw new EditError("the chat run ended before its edit was shown", "aborted", "nothing was changed");
      if (pending) throw new EditError("an edit is already waiting for review", "busy", "wait for the person's answer to it");
      p.checkRevision(body.revision as number, p.load().revision); // saved while it was checked: the live-sync poll may already have passed that revision
      const id = randomBytes(8).toString("hex"), view = { id, author: body.author, revision: body.revision, ...(scope ? { scope } : {}), ...(only ? { only } : {}), alternatives: shown };
      pending = { id, alts, revision: body.revision, author: body.author, why: body.why, allowInvalid, scope, only, view, res, applying: false };
      res.on("close", () => { if (pending?.id === id) expire("the agent stopped waiting for the review"); });
      proposalSeq++; broadcast("proposal", proposalNews());
    } catch (e) {
      for (const dir of held) void removeTemp(dir);
      throw e;
    }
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
        const files = [out, out + ".json"], fresh = !a.takes.has(key); // a kept take is played again until its edit ends: cache cleanup leaves it (dropTakes lets go)
        const stillWanted = () => {
          if (pending !== w) throw new EditError("the edit was answered while this version was drawn", "aborted");
          if (timelineStamps(p, tl) !== stamp) throw new EditError("a file this version plays changed while it was drawn; the take was dropped", "conflict");
        };
        // held before the take's numbers are written beside it: a cleanup may run while a file in use is waited for
        if (fresh) files.forEach(holdFile);
        try {
          stillWanted();
          await writeFileWhenFree(files[1], JSON.stringify({ range: r.range, duration: r.duration, has_audio: r.has_audio, loudness: r.loudness, qa: r.qa }), root, signal);
          stillWanted();
        } catch (e) {
          if (fresh) files.forEach(releaseFile);
          for (const f of files) try { rmSync(f, { force: true }); } catch { /* still in use: cache cleanup takes it, and the error in hand is the one to report */ }
          throw e;
        }
        a.takes.set(key, out);
        return r;
      },
      onProgress: (j) => { const now = Date.now(); if (now - last200 > 200) { last200 = now; broadcast("job", j); } },
      onDone: (j, r: any) => { j.url = fileUrl(r.output); broadcast("job", j); },
      onError: (j) => broadcast("job", j),
    });
    return managed.record;
  }
  /** the takes of the waiting edit and the media held for them are not kept past it: running takes are cancelled, files removed. A file that cannot be removed
   *  is reported on stderr, never thrown: the answer is already decided (an approved batch is committed) and both sides must hear it as it is */
  function dropTakes(w: NonNullable<typeof pending>) {
    for (const m of runner.list()) if (m.kind === "audition" && (m as Dict).proposal === w.id && m.status === "running") runner.cancel(m.id, "the edit was answered");
    for (const a of w.alts) for (const f of a.takes.values()) for (const g of [f, f + ".json"]) {
      releaseFile(g);
      try { rmSync(g, { force: true }); } catch (e: any) { notice(`a version kept for the answered edit could not be removed (${g}): ${e?.message ?? e}`); }
    }
    for (const a of w.alts) if (a.held) void removeTemp(a.held);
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
      const r = { ...(await api.apply(root, a.ops, { revision: w.revision, author: w.author, why: w.why, allowInvalid: w.allowInvalid, expect: a.expect, scope: w.scope, only: w.only, allowLargeDelete: true })), ...chosen };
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
   *  consent: true (else bad_request, nothing sent); it is the exact frame of the revision the page shows (a newer one is a conflict), written to previews/chat/.
   *  gone: the request closed (the page left, or the editor is closing) before the frame was ready: no picture is kept and no run starts, as when
   *  the chat is stopped meanwhile. */
  async function startChat(message: unknown, cli: unknown = "claude", review?: unknown, scopeIn?: unknown, frameIn?: unknown, gone?: AbortSignal, selectionIn?: unknown) {
    if (typeof message !== "string" || !message.trim() || message.length > 20_000) throw new EditError("a chat message is text of 1 to 20000 characters", "bad_request");
    if (!isChatCli(cli)) throw new EditError(`unknown agent CLI ${JSON.stringify(cli)}`, "bad_request", `one of ${CHAT_CLIS.join(", ")}`);
    if (typeof review !== "boolean") throw new EditError("a chat message names the review mode the page shows (review: true|false)", "bad_request");
    const scope = parseScope(scopeIn), want = frameWanted(frameIn), selection = parseSelection(selectionIn);
    if (chat.ctl) throw new EditError("the agent is still answering", "busy", "wait for it, or stop it");
    if (review !== chat.review) throw new EditError(`review mode is ${chat.review ? "on" : "off"} now, not as this page showed it; nothing was sent`, "conflict", "the panel shows the current mode: check it and send again");
    const selected = selection && selectionText(selectionNote(p.load(), selection.clips, selection.range)); // refuses an unknown id before anything starts
    const ctl = new AbortController(), release = () => { chat.ctl = undefined; chat.token = undefined; chat.scope = undefined; modeChanged(); };
    chat.ctl = ctl; // the chat is this message's from here on: no other message, mode change or reset gets in while its frame is drawn, and Stop ends it
    modeChanged();
    let frame: FrameNote | undefined;
    try {
      if (want) {
        const out = join(root, "previews", "chat", chatFrameName(want.revision, want.t, randomBytes(3).toString("hex")));
        ensureDir(root, join(root, "previews", "chat"));
        const n = await api.frameNote(root, want.revision, want.t, want.region, out, gone ? AbortSignal.any([gone, ctl.signal]) : ctl.signal);
        frame = { ...n, image: out, url: fileUrl(out) };
      }
      if (closed) throw new EditError("the editor is closing", "aborted");
      ctl.signal.throwIfAborted();
      if (chat.cli !== cli) { newConversation(); chat.cli = cli; } // a conversation belongs to the CLI that holds it
      const token = chat.review ? randomBytes(24).toString("hex") : undefined;
      const folder = chatFolder(); // before chat.session is read: a new folder drops it
      let said = "";
      const usual = defaultModel(cli);
      running = runChat(cli, root, folder, [message, selected, frame && frameText(frame)].filter(Boolean).join("\n\n"), chat.session, (e) => {
        if ((e.kind === "session" || e.kind === "done") && e.session) chat.session = e.session;
        if (e.kind !== "model") return broadcast("chat", e);
        const { kind: _, ...m } = e, named = JSON.stringify(m);
        if (named === said) return; // the log names a model when it answers first in a run, and again when another takes over
        said = named;
        broadcast("chat", e);
        chat.model = answeredBy(chat.model, m, usual);
        modeChanged();
      }, ctl.signal, token ? { url: `http://127.0.0.1:${(server.address() as any).port}/api/chat/proposal`, token } : undefined, scope, o.chatSetupMs); // throws missing_dependency before anything starts
      chat.token = token; chat.scope = scope;
      ctl.signal.addEventListener("abort", () => expire("the chat was stopped", "aborted"), { once: true });
      broadcast("chat", { kind: "user", text: message, review: !!token, ...(scope ? { scope } : {}), ...(selection ? { selection } : {}), ...(frame ? { frame } : {}) } satisfies ChatEvent);
    } catch (e) {
      release();
      if (ctl.signal.aborted && !closed) throw new EditError("the chat was stopped before the run started; nothing was sent", "aborted");
      throw e;
    }
    void running.finally(() => { release(); expire("the chat run ended", "aborted"); rest(); });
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
  /** the selection as the agent reads it, after the message */
  function selectionText(s: ReturnType<typeof selectionNote>) {
    const list = (xs: typeof s.clips) => xs.slice(0, 50).map((c) => `${JSON.stringify(c.id)} (${c.type} on ${c.track}${c.inside ? `, inside compound ${JSON.stringify(c.inside)}` : ""}, ${c.start}-${c.end} s)`).join(", ") + (xs.length > 50 ? `, and ${xs.length - 50} more` : "");
    return `[Selected in the editor when sending (context, not a limit: "this", "these" or "here" in the message mean it; when the message names something else, follow the message).`
      + (s.clips.length ? ` Selected clips: ${list(s.clips)}.` : "")
      + (s.range ? ` Marked range ${s.range.start}-${s.range.end} s${s.range.clips.length ? `, where these play: ${list(s.range.clips)}` : ", where no clip plays"}.` : "") + "]";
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
  const sync = () => {
    pushing = pushing.then(async () => {
      try {
        const s = await state();
        if (s.revision !== lastRev) { lastRev = s.revision; broadcast("state", s); plays.dropLeft(); } // a left Play shows a revision nobody will play again
        if (pending && s.revision !== pending.revision) expire(`the project changed (revision ${s.revision}) while the edit waited`);
      }
      catch (e: any) { broadcast("error", errJson(e)); }
    });
  };
  watchFile(p.file, { interval: 150 }, sync);
  openProjects.add(p);
  server.on("close", () => {
    closed = true;
    clearTimeout(idleTimer);
    unwatchFile(p.file, sync); // only its own: a newer editor of this project may already watch the file
    openProjects.delete(p);
    shortEditors.close();
    chat.ctl?.abort();
    void Promise.resolve(running).finally(async () => { if (scratch) { await removeTemp(scratch.dir); scratch.release(); } }); // once the agent is gone
    expire("the editor closed", "aborted");
    runner.abortAll();
    for (const c of clients) c.end();
    clients.clear();
    void api.closeFrameCache(root, openProjects.size > 0); // the decoded frames are the process's: kept while another editor is open
    // the build stops with the last editor, or with the one whose project alone uses its source
    void stopProxyBuild((file) => !openProjects.size || (usesFile(p, file) && ![...openProjects].some((other) => usesFile(other, file))));
  });
  const port = (server.address() as any).port;
  rest();
  return { url: `http://127.0.0.1:${port}/`, port, project: root, revision: p.load().revision, server, use: rest }; // use: the time starts over
}

/** The editors a server opens for other project folders: one per folder, each on a free port and stopped once unused for idleMs (stopped is told), all
 *  closed by close(). */
function editorsOf(idleMs: number, stopped?: () => void) {
  const editors = new Map<string, Promise<Awaited<ReturnType<typeof startUi>>>>();
  const drop = (d: string) => { editors.delete(d); stopped?.(); };
  return {
    count: () => editors.size,
    async open(d: string) {
      if (!editors.has(d)) editors.set(d, startUi(d, { port: 0, idle: { ms: idleMs, stopped: () => drop(d) } }).catch((e) => { drop(d); throw e; }));
      const editor = await editors.get(d)!;
      editor.use(); // the page it is about to load has the whole time to connect
      return editor.url;
    },
    close() { for (const e of editors.values()) e.then((u) => { u.server.closeAllConnections?.(); u.server.close(); }, () => {}); editors.clear(); },
  };
}

/** a path as one word of a command the person pastes into a shell */
const shellArg = (s: string) => (process.platform === "win32" ? `"${s}"` : `'${s.replaceAll("'", "'\\''")}'`);

/** The checks every request passes first (DNS-rebinding / cross-origin guards: only our own host, only our own pages' requests, same-origin writes, no path traversal); the URL and its path, or
 *  undefined once it has answered. An upload is the file's bytes; every other POST is JSON. Neither type can be sent cross-site without a preflight, which these servers never answer. */
function guard(req: IncomingMessage, res: ServerResponse, server: ReturnType<typeof createServer>): { url: URL; path: string } | undefined {
  let url: URL, path: string;
  try { url = new URL(req.url ?? "/", "http://x"); path = decodeURIComponent(url.pathname); }
  catch { throw new EditError("the request target is not a valid URL path", "bad_request"); }
  const port = (server.address() as any).port;
  if (!new Set([`127.0.0.1:${port}`, `localhost:${port}`]).has(req.headers.host ?? "")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "bad host" } });
  if (path.split(/[/\\]/).includes("..") || path.includes("\0")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: "path traversal rejected" } });
  // no other page may make this one compute or read anything (an <img> or fetch to the loopback port), another site's nor another local port's (the same site);
  // opening the page from a link is fine. A browser names the requester (same-origin: our own page; none: an address typed or bookmarked); other clients send nothing
  const from = req.headers["sec-fetch-site"];
  if (from !== undefined && from !== "same-origin" && from !== "none" && !(path === "/" && req.headers["sec-fetch-mode"] === "navigate")) return void json(res, 403, { ok: false, error: { code: "forbidden", message: `${from} request` } });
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
 *  (startUi, on a free port, one per project) and the page goes there. An editor unused for editorIdleMs stops; opening its project again starts a new one. */
export async function startDashboard(dir: string, o: { port?: number; editorIdleMs?: number } = {}) {
  if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 0 && o.port <= 65535)) throw new EditError(`port must be a whole number from 0 to 65535, got ${JSON.stringify(o.port)}`, "bad_value", "e.g. 4810; 0 picks a free port");
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new EditError(`${dir} is not a folder`, "not_found", "pass a project folder, or a folder of projects");
  const { PAGE, ASSETS } = await loadPage(), dashPage = PAGE.replace('<div id="app">', '<div id="app" data-dashboard>');
  const root = realpathSync(dir);
  const editors = editorsOf(o.editorIdleMs ?? EDITOR_IDLE_MS);
  /** a project folder of this dashboard by its name: one path segment, an existing real project directory unless `fresh` (then free) */
  const folder = (name: unknown, fresh = false) => {
    if (typeof name !== "string" || !/^[^/\\\0]+$/.test(name) || name.startsWith(".")) throw new EditError(`'${String(name)}' is not a project folder name`, "bad_value", "one folder name, not starting with a dot");
    const d = join(root, name), st = lstatSync(d, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new EditError(`${name} is a symlink`, "unsafe_path", "AgentCut never opens or duplicates symlinked project folders");
    const has = !!st?.isDirectory() && existsSync(join(d, "project.json")) && !copying.has(d);
    if (fresh ? !!st : !has) throw new EditError(fresh ? `${name} already exists` : `no project ${name}`, fresh ? "exists" : "not_found");
    return d;
  };
  const copying = new Set<string>(); // duplicates still being made: not yet a project to list or open
  const projects = () => readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && !copying.has(join(root, e.name)) && existsSync(join(root, e.name, "project.json"))).map((e) => {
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
    if (req.method === "GET" && (path === "/" || path.startsWith("/assets/"))) return page(req, res, path, dashPage, ASSETS);
    if (req.method === "GET" && path === "/api/projects") return json(res, 200, { ok: true, dir: root, presets: Object.keys(PRESETS), projects: projects() });
    const thumb = /^\/api\/projects\/([^/]+)\/thumb$/.exec(path);
    if (req.method === "GET" && thumb) {
      const d = folder(thumb[1]), gone = new AbortController();
      res.once("close", () => gone.abort());
      // drawn by its own Renderer, closed with it: an editor's cached ones are not the dashboard's to take
      const r = await limitThumb(async () => {
        gone.signal.throwIfAborted();
        const tl = new Project(d).load();
        return api.frameImage(d, +(totalDuration(resolveTimeline(tl)) * 0.25).toFixed(3), { scale: 240 / Math.max(tl.settings.width, tl.settings.height), signal: gone.signal });
      });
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
      copying.add(to);
      // a stop during a wait must not leave a half-copied folder that lists as a project
      const keep = untilExit(() => rmSync(to, { recursive: true, force: true }));
      try {
        await copyProjectTree(from, to, to, ownNames);
        await writeFileWhenFree(join(to, "project.json"), JSON.stringify({ ...srcTl, name: body.as }, null, 2), to);
      } catch (e) {
        rmSync(to, { recursive: true, force: true });
        throw e;
      } finally { keep(); copying.delete(to); }
      return json(res, 200, { ok: true, name: body.as });
    }
    if (path === "/api/open") return json(res, 200, { ok: true, url: await editors.open(folder(body.name)) });
    return json(res, 404, { ok: false, error: { code: "not_found", message: "no such route" } });
  });
  await listen(server, o.port);
  server.on("close", () => editors.close());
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

/** The built page (scripts/build-ui.ts). Run from source it is a generated file of the checkout, not in git: a missing one, or one built from other
 *  sources than the tree now holds, is refused. dist/ and the binary carry the page their build made, and have no sources to compare. */
let loaded: typeof import("./ui/page.gen.ts") | undefined; // checked once: the module stays in memory, so a later look at the tree says nothing about it
async function loadPage() {
  if (loaded) return loaded;
  const self = fileURLToPath(import.meta.url), src = dirname(self), source = self.endsWith(".ts");
  const refuse = (why: string) => new EditError(`the editor page ${why}`, "ui_not_built", "run `bun run ui` in the AgentCut folder, then start it again");
  if (source && !existsSync(join(src, "ui", "page.gen.ts"))) throw refuse("is not built (src/ui/page.gen.ts is missing)");
  const built = await import("./ui/page.gen.ts");
  if (source && fingerprint(join(src, ".."), built.SOURCES.files, DEFINES) !== built.SOURCES.hash) throw refuse("was built from older sources");
  return (loaded = built);
}
const ASSET_TYPE: Record<string, string> = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
/** gzip of each text, made once: the page and its assets do not change while the process runs */
const gzipped = new Map<string, Buffer>();
/** The page ("/", never cached: it names the assets of this build) or one of its assets (/assets/<name>: the name is a hash of the text, so the browser
 *  keeps it for good), gzipped when the browser accepts it. An unknown asset is 404. */
function page(req: IncomingMessage, res: ServerResponse, path: string, html: string, assets: Record<string, string>) {
  const name = path.slice("/assets/".length), text = path === "/" ? html : Object.hasOwn(assets, name) ? assets[name] : undefined;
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
async function copyProjectTree(src: string, dst: string, base: string, skipRoot?: Set<string>) {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (skipRoot?.has(e.name) || (e.isFile() && isTempName(e.name))) continue; // a write still running (an import copying)
    const from = join(src, e.name), to = join(dst, e.name);
    if (e.isSymbolicLink()) throw new EditError(`cannot duplicate symlink '${e.name}'`, "unsafe_path", "replace symlinks inside the project with regular files or directories before duplicating");
    if (e.isDirectory()) { ensureDir(base, to); await copyProjectTree(from, to, base); }
    else if (e.isFile()) await copyFile(from, to, base);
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
