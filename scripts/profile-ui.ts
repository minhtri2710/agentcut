// usage: bun scripts/profile-ui.ts [--out DIR] [--only small,medium,large,audio60,fx4k,av] [--parts select,seek,arrow,scrub,zoom,scroll,play,longplay,interact,memory,concurrent,layout] [--long-seconds 30] [--samples N] [--play-samples N] [--keep]
// Interaction measurements of the editor page in real Chrome, contained as the browser suite is (tests/chrome.ts), over projects generated
// here with ffmpeg in a fresh tmp dir. The server is a separate `agentcut ui` process, as a person runs it. Times are read on the page's clock
// (event timeStamp, MutationObserver commits, the next animation frame, image loads, requestVideoFrameCallback). Synthetic lab input on one
// machine: no number here is field INP, and nothing here is a gate. Writes results.json and screenshots to --out (default: inside the tmp dir,
// which is removed unless --keep).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { chromeHint, containOrExit, launchChrome, resolveChrome } from "../tests/chrome.ts";
import { ff, makeTmp, removeTmp, sleep } from "../tests/harness.ts";
import { parseFlashes, parseSilenceEnds, pairNearest, playSummary, scheduleError, type Session, stat, sustainedOf } from "./play-metrics.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const CHROME = resolveChrome();
if (!CHROME) { console.error(`profile-ui: Chrome not found (${chromeHint()})`); process.exit(1); }
const root = resolve(import.meta.dir, "..");
const tmp = makeTmp("uibench");
const out = resolve(arg("--out") ?? join(tmp, "out"));
mkdirSync(out, { recursive: true });
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const { applyLatest } = await import("../tests/harness.ts");
const api = await import("../tests/author-api.ts");
const only = arg("--only")?.split(",");
const want = (n: string) => !only || only.includes(n);
const parts = arg("--parts")?.split(","), part = (n: string) => !parts || parts.includes(n); // load is always measured
/** --samples N: at least N trials of selection, seek, arrow and scrub (their own counts when fewer); --play-samples N: cold Plays and each kind of repeat.
 *  The inputs are the same sequence at any count (positions from i), so a larger run's first trials are a smaller run's */
const count = (k: string) => { const v = arg(k); if (v === undefined) return 0; const n = Number(v); if (!(Number.isInteger(n) && n >= 1 && n <= 500)) throw new Error(`${k} must be a whole number in [1, 500], got ${v}`); return n; };
const SAMPLES = count("--samples"), PLAYS = count("--play-samples"), atLeast = (n: number) => Math.max(n, SAMPLES);

// ---------------------------------------------------------------- fixtures: bounded, generated here
const media = join(tmp, "media");
mkdirSync(media);
const SRC = join(media, "src720.mp4"), SRC4K = join(media, "src4k.mp4"), STILL = join(media, "still.jpg"), LONG = join(media, "long60m.m4a"), AV = join(media, "av.mp4");
// the A/V fixture: a white picture on every 15th frame (each 0.5 s at 30 fps) and a 10 ms 1 kHz click at each 0.5 s, so both should land together
const AV_PERIOD = 0.5, AV_SECONDS = 20;
const g0 = performance.now();
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=60", "-f", "lavfi", "-i", "sine=frequency=440:duration=60", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", SRC);
ff("-f", "lavfi", "-i", "mandelbrot=size=1920x1080", "-frames:v", "1", STILL);
if (want("fx4k")) ff("-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30:duration=8", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", SRC4K);
if (want("av")) ff("-f", "lavfi", "-i", `color=c=black:s=640x360:r=30:d=${AV_SECONDS},format=yuv420p,geq=lum='if(eq(mod(N,15),0),235,16)':cb=128:cr=128`,
  "-f", "lavfi", "-i", `aevalsrc='if(lt(mod(t,${AV_PERIOD}),0.01),0.9*sin(2*PI*1000*t),0)':s=48000:d=${AV_SECONDS}`, "-ac", "2",
  "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", AV);
if (want("audio60")) ff("-f", "lavfi", "-i", "sine=frequency=220:duration=3600", "-af", "volume='0.15+0.85*abs(sin(t/3))':eval=frame", "-ac", "1", "-c:a", "aac", "-b:a", "48k", LONG);
console.log(`media generated in ${((performance.now() - g0) / 1000).toFixed(1)} s`);

type Fixture = { name: string; spec: string; build: (dir: string) => Promise<void>; zoomMax?: boolean; concurrent?: boolean; av?: boolean };
const vid = (i: number, d: number) => ({ op: "add_clip", track: "main", src: SRC, in: (i * 2.5) % 55, duration: d });
const FIXTURES: Fixture[] = ([
  { name: "small", spec: "30 s, 20 video clips on main, 3 titles, music bed (1920x1080 30 fps)", build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [...Array.from({ length: 20 }, (_, i) => vid(i, 1.5)),
      ...[0, 10, 20].map((at) => ({ op: "add_clip", track: "text", text: "Title " + at, at: at + 0.3, duration: 2.5, preset: "title_bold" })),
      { op: "add_clip", track: "music", src: SRC, until_end: true }]);
  } },
  { name: "medium", spec: "5 min, 150 clips on main (every 5th a still, a crossfade every 10th), 30 titles, 20 markers, music bed; a second tab and an outside writer", concurrent: true, build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [...Array.from({ length: 150 }, (_, i) => i % 5 === 4 ? { op: "add_clip", track: "main", src: STILL, duration: 2 } : { ...vid(i, 2), ...(i % 10 === 8 ? { transition: "crossfade" } : {}) }),
      ...Array.from({ length: 30 }, (_, i) => ({ op: "add_clip", track: "text", text: "Point " + i, at: i * 10 + 0.5, duration: 3, preset: "subtitle_box" })),
      ...Array.from({ length: 20 }, (_, i) => ({ op: "add_marker", t: i * 15, label: "m" + i })),
      { op: "add_clip", track: "music", src: SRC, until_end: true }]);
  } },
  { name: "large", spec: "30 min, 1000 clips on main (every 7th a still), 200 titles, 100 overlay stills, 60 markers, music bed", build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [...Array.from({ length: 1000 }, (_, i) => i % 7 === 6 ? { op: "add_clip", track: "main", src: STILL, duration: 1.8 } : vid(i, 1.8)),
      ...Array.from({ length: 200 }, (_, i) => ({ op: "add_clip", track: "text", text: "Card " + i, at: i * 9 + 0.5, duration: 3, preset: "title_bold" })),
      ...Array.from({ length: 100 }, (_, i) => ({ op: "add_clip", track: "overlay", src: STILL, at: i * 18 + 2, duration: 4, size: ["25%", "25%"], position: "top_right" })),
      ...Array.from({ length: 60 }, (_, i) => ({ op: "add_marker", t: i * 30, label: "m" + i })),
      { op: "add_clip", track: "music", src: SRC, until_end: true }]);
  } },
  { name: "c10k", spec: "10k clips: 8000 colour clips on main (a video every 100th, a crossfade every 50th), 800 titles attached to every 10th, 1200 overlapping overlays, music bed", build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [...Array.from({ length: 8000 }, (_, i) => i % 100 === 99 ? { ...vid(i, 1), ...(i % 50 === 49 ? { transition: "crossfade" } : {}) }
      : { op: "add_clip", track: "main", type: "color", color: i % 2 ? "#204060" : "#603020", duration: 1, ...(i % 50 === 49 ? { transition: "crossfade" } : {}) }),
      { op: "add_clip", track: "music", src: SRC, until_end: true }]);
    const ids = JSON.parse(readFileSync(join(d, "project.json"), "utf8")).tracks.find((t: any) => t.id === "main").clips.map((c: any) => c.id);
    await applyLatest(d, [...Array.from({ length: 800 }, (_, i) => ({ op: "add_clip", track: "text", text: "T" + i, attach_to: ids[i * 10], offset: 0.1, duration: 0.8 })),
      ...Array.from({ length: 1200 }, (_, i) => ({ op: "add_clip", track: "overlay", type: "color", color: "#ffffff80", at: i * 0.7, duration: 1.5, size: ["20%", "20%"] }))]);
  } },
  { name: "audio60", spec: "60 min: 60 one-minute video clips, a 60 min audio bed, 10 six-minute voice pieces; zoom at its maximum (400 px/s)", zoomMax: true, build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [...Array.from({ length: 60 }, () => ({ op: "add_clip", track: "main", src: SRC, duration: 60 })),
      { op: "add_clip", track: "music", src: LONG, until_end: true },
      ...Array.from({ length: 10 }, (_, i) => ({ op: "add_clip", track: "voice", src: LONG, in: i * 360, at: i * 360, duration: 359 }))]);
  } },
  { name: "fx4k", spec: "4K 30 fps, 16 s: 4K clips with looks, grain, vignette, glitch, a speed ramp, a masked 4K picture-in-picture, transitions, 3 titles, word captions, a whole-video VHS", build: async (d) => {
    api.create(d, { preset: "4k" });
    await applyLatest(d, [
      { op: "add_clip", track: "main", src: SRC4K, id: "k1", duration: 4, color: { look: "teal_orange" } },
      { op: "add_clip", track: "main", src: STILL, id: "k2", duration: 4, motion: "ken_burns", transition: { type: "zoom_blur", duration: 0.4 } },
      { op: "add_clip", track: "main", src: SRC4K, id: "k3", in: 2, duration: 4, transition: "crossfade", color: { look: "cinematic", exposure: 0.2 } },
      { op: "add_clip", track: "main", src: SRC4K, id: "k4", duration: 4, transition: "dip_black" },
      { op: "set_keyframes", id: "k4", prop: "speed", keyframes: [[0, 1], [1, 0.25, "ease_in_out"], [2, 2]] },
      { op: "add_effect", id: "k1", type: "grain" }, { op: "add_effect", id: "k3", type: "vignette" }, { op: "add_effect", id: "k3", type: "glitch", start: 1, duration: 0.5 },
      { op: "add_clip", track: "overlay", src: SRC4K, at: 2, duration: 8, size: [1200, 1200], mask: { shape: "circle", feather: 6 }, position: "bottom_left", shadow: true, border: { color: "white", width: 6 } },
      ...["neon", "gradient", "title_bold"].map((preset, i) => ({ op: "add_clip", track: "text", text: "4K " + preset, at: i * 5 + 0.3, duration: 3, preset })),
      { op: "add_captions", words: Array.from({ length: 30 }, (_, i) => ({ text: "word" + i, start: i * 0.5, end: i * 0.5 + 0.45 })), preset: "tiktok" },
      { op: "add_effect", type: "vhs", start: 0, duration: 2 },
    ]);
  } },
  { name: "av", spec: `${AV_SECONDS} s, one 640x360 clip: a white frame and a click together every ${AV_PERIOD} s (1920x1080 30 fps)`, av: true, build: async (d) => {
    api.create(d, { preset: "landscape" });
    await applyLatest(d, [{ op: "add_clip", track: "main", src: AV, duration: AV_SECONDS }]);
  } },
  ...(process.env.AGENTCUT_PROFILE_YUKA ? [{ name: "yuka", spec: "Yuka 27 s 1080x1920: 13 main clips (HLG HEVC originals + SDR iPhone + JPEG), 7 titles, music bed (isolated copy)", build: async (d: string) => {
    api.create(d, { preset: "reels" });
    const fresh = JSON.parse(readFileSync(join(d, "project.json"), "utf8")), src = JSON.parse(readFileSync(join(process.env.AGENTCUT_PROFILE_YUKA!, "project.json"), "utf8"));
    writeFileSync(join(d, "project.json"), JSON.stringify({ ...src, revision: fresh.revision }, null, 2));
  } }] : []),
] as Fixture[]).filter((f) => want(f.name));

// ---------------------------------------------------------------- page instrumentation, installed before the page's own script
// B: input records (timeStamp, first DOM commit after it, the animation frame after that), playhead writes, frame fetches and the picture
// each one became, video presentation, long tasks and Event Timing entries.
const HOOK = `(function () {
  var B = window.__b = { down: [], up: [], move: [], ph: [], frames: [], fetches: [], inputs: [], rev: [], playing: [], jobs: [], lanesMut: 0, mut: 0, long: [], ev: [] };
  var f = window.fetch, byBlob = new Map(), byUrl = new Map(), c = URL.createObjectURL;
  window.fetch = function (u) {
    var s = String(u);
    if (s === "/api/render") { var body = JSON.parse(arguments[1].body); return f.apply(this, arguments).then(function (r) { r.clone().json().then(function (j) { if (j && j.id) B.jobs.push({ id: j.id, status: j.status, joined: !!j.joined, progress: j.progress, start: body.start, end: body.end }); }, function () {}); return r; }); }
    if (s.indexOf("/api/frame") !== 0) return f.apply(this, arguments);
    var q = new URL(s, location.href).searchParams, rec = { t: +q.get("t"), scale: +q.get("scale"), start: performance.now(), end: null, outcome: null };
    B.fetches.push(rec);
    var done = function (o) { if (!rec.outcome) { rec.end = performance.now(); rec.outcome = o; } };
    return f.apply(this, arguments).then(function (r) {
      if (!r.ok) { done("error"); return r; }
      var b = r.blob.bind(r);
      r.blob = function () { return b().then(function (x) { done("ok"); byBlob.set(x, rec); return x; }, function (e) { done(e && e.name === "AbortError" ? "abort" : "fail"); throw e; }); };
      return r;
    }, function (e) { done(e && e.name === "AbortError" ? "abort" : "fail"); throw e; });
  };
  URL.createObjectURL = function (b) { var u = c.call(URL, b); if (byBlob.has(b)) byUrl.set(u, byBlob.get(b)); return u; };
  document.addEventListener("load", function (e) { var n = e.target; if (n && n.id === "frame") { var r = byUrl.get(n.src); B.frames.push({ at: performance.now(), t: r ? r.t : null, scale: r ? r.scale : null, reqStart: r ? r.start : null }); } }, true);
  document.addEventListener("mousemove", function (e) { B.move.push([e.timeStamp, e.clientX]); }, true);
  var input = function (e) { B.inputs.push({ type: e.type, key: e.key, ts: e.timeStamp, mut: null, frame: null }); };
  document.addEventListener("mousedown", function (e) { B.down.push(e.timeStamp); input(e); }, true);
  document.addEventListener("mouseup", function (e) { B.up.push(e.timeStamp); }, true);
  document.addEventListener("keydown", input, true);
  B.waiting = 0; document.addEventListener("waiting", function (e) { if (e.target.id === "video") B.waiting++; }, true); // the video stalled for data while it played
  document.addEventListener("playing", function (e) { var v = e.target, t0 = performance.now(); v.requestVideoFrameCallback(function (now) { B.playing.push({ playing: t0, cb: now }); }); }, true);
  // one session per src the video is given (loadstart) until it is taken away (emptied): every picture presented, every waiting, and every 250 ms the
  // buffered headroom and the dropped-frame count. Bounded: 20000 pictures, 2000 waitings and 4800 samples a session (counted when cut), the last 64 sessions.
  // With B.av set (the A/V fixture): each picture's mean luma from an 8x8 draw, to find the flashes the page presented.
  B.sessions = []; B.sessionsCut = 0; var cur = null, tick = 0, luma = null;
  var lumaOf = function (v) { try { luma = luma || document.createElement("canvas").getContext("2d", { willReadFrequently: true }); luma.canvas.width = luma.canvas.height = 8; luma.drawImage(v, 0, 0, 8, 8); var d = luma.getImageData(0, 0, 8, 8).data, s = 0; for (var i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; return Math.round(s / 64); } catch (x) { return -1; } };
  // With B.av: the element's sound through Web Audio (a pass-through tap, so it plays as before, 256 samples later): the page time each click onset is sent to
  // the output (the audio clock mapped by getOutputTimestamp, its output latency included), for the audible offset against the flash's presentation time.
  var actx = null;
  var tap = function (v) {
    if (v.__tap) return; v.__tap = true;
    try {
      actx = actx || new AudioContext();
      var src = actx.createMediaElementSource(v), sp = actx.createScriptProcessor(256, 2, 2), last = -1;
      src.connect(sp); sp.connect(actx.destination);
      sp.onaudioprocess = function (e) {
        for (var c = 0; c < 2; c++) e.outputBuffer.getChannelData(c).set(e.inputBuffer.getChannelData(c));
        var x = e.inputBuffer.getChannelData(0);
        for (var k = 0; k < x.length; k++) if (Math.abs(x[k]) > 0.3) {
          var ct = e.playbackTime + k / actx.sampleRate;
          if (ct - last > 0.2 && cur && cur.clicks.length < 4000) { var ts = actx.getOutputTimestamp(); cur.clicks.push([ts.performanceTime + (ct - ts.contextTime) * 1000, v.currentTime, actx.outputLatency || 0, actx.baseLatency || 0]); }
          last = ct; break;
        }
      };
      if (actx.state !== "running") actx.resume();
    } catch (err) { B.audioErr = String(err); }
  };
  var close = function (how) { if (!cur) return; cur[how] = performance.now(); clearInterval(tick); cur = null; };
  document.addEventListener("loadstart", function (e) {
    var v = e.target; if (v.id !== "video") return;
    close("stopped");
    var s = cur = { t0: performance.now(), src: String(v.currentSrc || v.src).replace(location.origin, ""), frames: [], framesCut: 0, waits: [], waitsCut: 0, buf: [], bufCut: 0, ended: null, stopped: null, error: null, luma: [], clicks: [] };
    if (B.av) tap(v);
    B.sessions.push(s); if (B.sessions.length > 64) { B.sessions.shift(); B.sessionsCut++; }
    var cb = function (now, md) {
      if (s.stopped !== null) return;
      if (s.frames.length < 20000) { s.frames.push([now, md.mediaTime, md.presentedFrames, md.expectedDisplayTime, v.playbackRate]); if (B.av) s.luma.push(lumaOf(v)); } else s.framesCut++;
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
    tick = setInterval(sample, 250);
  }, true);
  // a buffer and quality sample of the open session; also at ended and right before the profiler's Stop (B.sample: a Stop's load() resets the element,
  // so a sample after it would read an empty one), so the last drops are counted
  var sample = B.sample = function () {
    var s = cur, v = document.getElementById("video"); if (!s || !v) return;
    if (s.buf.length >= 4800) { s.bufCut++; return; }
    var b = v.buffered, h = 0, q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { droppedVideoFrames: -1, totalVideoFrames: -1 };
    for (var i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 1e-3 && b.end(i) >= v.currentTime) h = b.end(i) - v.currentTime;
    s.buf.push([performance.now(), v.currentTime, +h.toFixed(3), v.readyState, q.droppedVideoFrames, q.totalVideoFrames]);
  };
  document.addEventListener("emptied", function (e) { if (e.target.id === "video") close("stopped"); }, true);
  document.addEventListener("ended", function (e) { if (e.target.id === "video" && cur) { sample(); cur.ended = performance.now(); } }, true);
  document.addEventListener("error", function (e) { var v = e.target; if (v.id === "video" && cur) cur.error = (v.error && (v.error.code + " " + v.error.message)) || "error"; }, true);
  document.addEventListener("waiting", function (e) { if (e.target.id === "video" && cur) { if (cur.waits.length < 2000) cur.waits.push([performance.now(), e.target.currentTime]); else cur.waitsCut++; } }, true);
  new MutationObserver(function (list) {
    var now = performance.now(), pend = B.inputs.filter(function (i) { return i.mut === null && i.ts <= now; });
    pend.forEach(function (i) { i.mut = now; });
    if (pend.length) requestAnimationFrame(function () { var t = performance.now(); pend.forEach(function (i) { i.frame = t; }); });
    for (var k = 0; k < list.length; k++) {
      var m = list[k], n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      B.mut++;
      if (!n) continue;
      if (n.id === "ph" && m.attributeName === "style") B.ph.push([now, parseFloat(n.style.left)]);
      else if (n.closest("#lanes")) B.lanesMut++;
      else if (n.closest("#rev")) B.rev.push([now, document.getElementById("rev").textContent]);
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  try { new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { B.long.push([e.startTime, e.duration]); }); }).observe({ type: "longtask", buffered: true }); } catch (e) {}
  try { new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { B.ev.push([e.name, e.startTime, e.duration]); }); }).observe({ type: "event", durationThreshold: 16, buffered: true }); } catch (e) {}
  window.$ = function (id) { return document.getElementById(id); };
})()`;

// ---------------------------------------------------------------- the browser
const profile = containOrExit(tmp, "profile-ui");
const chrome = launchChrome(CHROME, profile, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(tmp, "chrome")}`, "--no-first-run", "--use-mock-keychain",
  "--password-store=basic", "--no-default-browser-check", "--disable-gpu", "--window-size=1440,900", "about:blank"]);
const exited = new Promise<void>((ok) => chrome.once("close", () => ok()));
let ws: WebSocket | undefined, seq = 0;
const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
const cdp = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((ok, fail) => {
  const id = ++seq, to = setTimeout(() => { pending.delete(id); fail(new Error(`${method}: no answer in 120 s`)); }, 120_000);
  pending.set(id, { ok: (v) => { clearTimeout(to); ok(v); }, fail: (e) => { clearTimeout(to); fail(e); } });
  ws!.send(JSON.stringify({ id, method, params, sessionId }));
});
const net = new Map<string, { sid: string; kind: string; done?: string }>();
const kindOf = (u: string) => { const p = new URL(u).pathname; return p.startsWith("/api/") ? p.split("/")[2] : p.startsWith("/files/") ? "files" : p.startsWith("/assets/") || p === "/" ? "page" : "other"; };

type Tab = { sid: string; targetId: string; js: (e: string) => Promise<any>; until: (what: string, e: string, ms?: number) => Promise<boolean> };
async function openTab(): Promise<Tab> {
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const sid = (await cdp("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  const js = async (e: string) => {
    const r = await cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }, sid);
    if (r.exceptionDetails) throw new Error(`${e.slice(0, 80)}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  const until = async (what: string, e: string, ms = 30_000) => {
    const s = Date.now();
    while (Date.now() - s < ms) { try { if (await js(e)) return true; } catch { /* the page is loading */ } await sleep(40); }
    console.log(`    (timed out waiting for ${what})`);
    return false;
  };
  for (const m of ["Runtime.enable", "Page.enable", "Network.enable", "Performance.enable"]) await cdp(m, {}, sid);
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOK }, sid);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
  return { sid, targetId, js, until };
}
const mouse = (tab: Tab, type: string, x: number, y: number) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, tab.sid);
const click = async (tab: Tab, x: number, y: number) => { await mouse(tab, "mousePressed", x, y); await mouse(tab, "mouseReleased", x, y); };
const key = async (tab: Tab, k: string, code: string, vk: number) => { for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk }, tab.sid); };
const metrics = async (tab: Tab) => Object.fromEntries((await cdp("Performance.getMetrics", {}, tab.sid)).metrics.map((m: any) => [m.name, m.value]));
const WORK = ["ScriptDuration", "TaskDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount"];
const delta = (a: any, b: any) => Object.fromEntries(WORK.map((k) => [k, +(b[k] - a[k]).toFixed(4)]));
const B = (tab: Tab, e: string) => tab.js(`(function(B){return ${e}})(window.__b)`);
const shot = async (tab: Tab, name: string) => writeFileSync(join(out, name + ".png"), Buffer.from((await cdp("Page.captureScreenshot", { format: "png" }, tab.sid)).data, "base64"));

// ---------------------------------------------------------------- statistics (stat, in play-metrics.ts): nearest rank over the finite samples; missing = samples that never arrived
/** the bytes of the files under a directory (0 when it is missing); at most 20000 entries are visited */
const dirBytes = (d: string) => {
  let n = 0, seen = 0;
  const walk = (p: string) => { let es; try { es = readdirSync(p, { withFileTypes: true }); } catch { return; } for (const e of es) { if (++seen > 20000) return; const q = join(p, e.name); if (e.isDirectory()) walk(q); else if (e.isFile()) try { n += statSync(q).size; } catch { /* removed meanwhile */ } } };
  walk(d);
  return n;
};
/** the A/V fixture's finished play files: in each, the flashes (signalstats luma) paired with the clicks (silencedetect's ends) */
const fileAv = (dir: string) => {
  const ui = join(dir, "previews", "ui");
  let files: string[] = [];
  try { files = readdirSync(ui).filter((f) => /^play-.*\.mp4$/.test(f)); } catch { /* none */ }
  return files.map((f) => {
    const run = (a: string[]) => spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-i", join(ui, f), ...a, "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 });
    const v = run(["-an", "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG"]), au = run(["-vn", "-af", "silencedetect=noise=-30dB:d=0.05"]);
    if (v.status !== 0 || au.status !== 0) return { file: f, error: (v.status !== 0 ? v.stderr : au.stderr).slice(-400) };
    const flashes = parseFlashes(v.stderr), clicks = parseSilenceEnds(au.stderr);
    // ms: the click's onset after the flash's picture; silencedetect resolves its end to a sample, the picture to a frame
    return { file: f, flashes: flashes.length, clicks: clicks.length, clickAfterFlashMs: pairNearest(flashes.map((x) => x * 1000), clicks.map((x) => x * 1000), (AV_PERIOD * 1000) / 2) };
  });
};
/** the resident memory of a process and every process under it, MB */
const treeRss = (pid: number) => {
  const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const ids = new Set([pid]);
  for (let grew = true; grew; ) { grew = false; for (const [p, pp] of rows) if (ids.has(pp) && !ids.has(p)) { ids.add(p); grew = true; } }
  return Math.round(rows.filter(([p]) => ids.has(p)).reduce((s, r) => s + r[2], 0) / 1024);
};

async function startServer(dir: string): Promise<{ url: string; ch: ChildProcess }> {
  const ch = spawn(process.execPath, ["--no-install", "--no-env-file", `--config=${join(root, "scripts/bunfig.empty.toml")}`, join(root, "src/cli.ts"), "ui", dir, "--port", "0"], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise<string>((ok, fail) => {
    let o = "", e = "";
    const to = setTimeout(() => fail(new Error(`ui server did not start: ${e}`)), 60_000);
    ch.stderr!.on("data", (c) => { e += c; process.stderr.write(`[ui ${dir.split("/").pop()}] ${c}`); }); // the server's own errors go with the run's log
    ch.on("exit", (code, sig) => { if (code !== null && code !== 0) console.error(`[ui ${dir.split("/").pop()}] exited ${code ?? sig}`); });
    ch.stdout!.on("data", (c) => { o += c; if (o.includes("\n")) { clearTimeout(to); try { ok(JSON.parse(o.split("\n")[0]).url); } catch (x) { fail(x); } } });
  });
  return { url, ch };
}
const stopServer = async (ch: ChildProcess) => { ch.kill("SIGTERM"); await Promise.race([new Promise((ok) => ch.once("close", ok)), sleep(5000)]); if (ch.exitCode === null && ch.signalCode === null) ch.kill("SIGKILL"); };

/** the ruler's left edge and middle, the zoom, the visible part of the lanes, the duration */
const ruler = (tab: Tab) => tab.js(`(function(){var r=$("ruler").getBoundingClientRect(), s=$("scroll").getBoundingClientRect();return {x:r.left,y:r.top+r.height/2,pps:+$("zoom").getAttribute("aria-valuenow"),view0:s.left+157,view1:s.right-16,total:parseFloat($("dur").textContent)}})()`);
/** the clips with at least 24 px in view (lanes and ruler excluded), each with the middle of its visible part */
const visibleClips = (tab: Tab) => tab.js(`(function(){var s=$("scroll").getBoundingClientRect(),l=s.left+160,rr=s.right-16,b=s.bottom-16;return [].map.call(document.querySelectorAll("#lanes .clip"),function(n){var r=n.getBoundingClientRect(),a=Math.max(r.left,l),z=Math.min(r.right,rr);return [n.dataset.id,(a+z)/2,r.top+r.height/2,z-a,r.top>=s.top&&r.bottom<=b]}).filter(function(x){return x[3]>24&&x[4]}).map(function(x){return [x[0],x[1],x[2]]})})()`) as Promise<[string, number, number][]>;
const domCounts = (tab: Tab) => tab.js(`({nodes:document.getElementsByTagName("*").length,clips:document.querySelectorAll("#lanes .clip").length,thumbImgs:document.querySelectorAll(".clip-thumbs img").length,ticks:document.querySelectorAll(".tick").length,markers:document.querySelectorAll(".marker").length,kf:document.querySelectorAll("#lanes .kf").length,waveBars:[].reduce.call(document.querySelectorAll("svg.wave path"),function(s,p){return s+(p.getAttribute("d").match(/M/g)||[]).length},0),innerWidth:parseFloat($("inner").style.width)})`);
/** the page shows this revision (its header: "rev N · ...") */
const shownRev = (n: number) => `$("rev").textContent.indexOf("rev ${n} ") === 0`;
/** every clip of the page's loaded state that overlaps the visible lanes has a node (from the state's times and the zoom, not from what is drawn) */
const inViewDrawn = `(window.__stc=window.__stc||fetch("/api/state").then(function(r){return r.json()})).then(function(S){var sc=$("scroll"),pps=+$("zoom").getAttribute("aria-valuenow"),a=sc.scrollLeft/pps,b=(sc.scrollLeft+sc.clientWidth-156)/pps,ids=new Set([].map.call(document.querySelectorAll("#lanes .clip"),function(n){return n.dataset.id}));
  return S.timeline.tracks.every(function(t){return t.clips.every(function(c){var s=+(c.start||0),e=s+(+(c.duration||0));return e<=a||s>=b||ids.has(c.id)})})})`;
const setZoomKey = async (tab: Tab, k: "End" | "Home") => { await tab.js(`$("zoom").focus()`); await key(tab, k, k, k === "End" ? 35 : 36); await tab.js("document.activeElement.blur()"); };

async function measureFixture(fx: Fixture) {
  const dir = join(tmp, fx.name), tb = performance.now();
  await fx.build(dir);
  const pj = JSON.parse(readFileSync(join(dir, "project.json"), "utf8")), clips = pj.tracks.reduce((s: number, t: any) => s + t.clips.length, 0), rev = pj.revision;
  const transitions = pj.tracks.reduce((s: number, t: any) => s + t.clips.filter((c: any) => c.transition).length, 0);
  const res: any = { spec: fx.spec, topLevelClips: clips, transitions, buildSeconds: +((performance.now() - tb) / 1000).toFixed(1), loadAvgBefore: loadavg().map((x) => +x.toFixed(2)) };
  console.log(`\n${fx.name}: ${fx.spec} (${clips} top-level clips)`);
  const srv = await startServer(dir), tab = await openTab();
  const step = (what: string) => console.log(`  ${what}`);
  try {
    // load: the first on a fresh server and fresh caches, then three reloads
    const loadOnce = async () => {
      await cdp("Page.navigate", { url: srv.url }, tab.sid);
      // ready: the page shows the file's revision, its first picture, and a node for every clip the server's state puts in the view (the timeline draws
      // only what is near its view, so a count of all the project's clips is not a readiness test); the state's own clip count is checked apart
      const ok = await tab.until("revision, first picture and the clips in view", `${shownRev(rev)} && window.__b.frames.length > 0 && ${inViewDrawn}`, 180_000);
      const modelClips = await tab.js(`fetch("/api/state").then(function(r){return r.json()}).then(function(s){return s.timeline.tracks.reduce(function(n,t){return n+t.clips.length},0)})`);
      if (modelClips !== clips) throw new Error(`the server's state has ${modelClips} top-level clips, project.json ${clips}`);
      return ok ? await tab.js(`(function(){var n=performance.getEntriesByType("navigation")[0];return {domContentLoaded:+n.domContentLoadedEventEnd.toFixed(1),firstPicture:+window.__b.frames[0].at.toFixed(1)}})()`) : { failed: true };
    };
    step("load");
    res.loadCold = await loadOnce();
    const warm: any[] = [];
    for (let i = 0; i < 3; i++) warm.push(await loadOnce());
    res.loadWarm = { firstPicture: stat(warm.map((w) => w.firstPicture ?? NaN)), domContentLoaded: stat(warm.map((w) => w.domContentLoaded ?? NaN)) };
    await sleep(2000); // thumbnails and peaks settle
    if (fx.av) await tab.js("window.__b.av = true"); // each presented picture's luma (the hook), on this page from now on
    if (fx.zoomMax) { await setZoomKey(tab, "End"); await sleep(2000); }
    await cdp("HeapProfiler.collectGarbage", {}, tab.sid);
    const m0 = await metrics(tab);
    res.dom = { ...(await domCounts(tab)), jsHeapMB: +(m0.JSHeapUsedSize / 2 ** 20).toFixed(1), listeners: m0.JSEventListeners, zoom: (await ruler(tab)).pps };
    res.serverTreeRssMB = treeRss(srv.ch.pid!);
    await shot(tab, fx.name);

    // selection: a press on a visible clip -> first DOM commit -> next animation frame
    if (part("select")) {
    step("selection");
    const vis = await visibleClips(tab), sel: number[] = [], selCommit: number[] = [], selWork: any[] = [];
    for (let i = 0; i < atLeast(30) && vis.length; i++) {
      const [id, x, y] = vis[(i * 7) % vis.length], k = await B(tab, "B.inputs.length"), m1 = await metrics(tab);
      await click(tab, x, y);
      await tab.until(`selected ${id}`, `$("selinfo").textContent.indexOf(${JSON.stringify(id + " ")}) === 0 && window.__b.inputs[${k}] && window.__b.inputs[${k}].frame !== null`, 10_000);
      const r = await B(tab, `B.inputs[${k}]`);
      sel.push(r?.frame != null ? r.frame - r.ts : NaN); selCommit.push(r?.mut != null ? r.mut - r.ts : NaN);
      await sleep(150);
      if (i < 5) selWork.push(delta(m1, await metrics(tab)));
    }
    res.selection = { toNextFrame: stat(sel), toCommit: stat(selCommit), visibleClips: vis.length, workFirst5: selWork };
    }

    // a click on the ruler -> the picture requested after the release is shown
    const seekAt = async (x: number, y: number) => {
      const f = await B(tab, "B.frames.length"), u = await B(tab, "B.up.length");
      await click(tab, x, y);
      const up = await B(tab, `B.up[${u}]`);
      await tab.until("seek picture", `window.__b.frames.slice(${f}).some(function(r){return r.reqStart>=${up}})`, 60_000);
      const r = await B(tab, `B.frames.slice(${f}).filter(function(r){return r.reqStart>=${up}})[0]`);
      return r ? r.at - up : NaN;
    };
    let rb = await ruler(tab);
    const span = () => Math.min(rb.view1, rb.x + rb.total * rb.pps) - rb.view0;
    if (part("seek")) {
      step("seek");
      const seeks: number[] = [];
      for (let i = 0; i < atLeast(20); i++) seeks.push(await seekAt(rb.view0 + span() * ((i * 0.37) % 1), rb.y));
      res.seekClick = { ...stat(seeks), raw: seeks.map((x) => +x.toFixed(1)), loadAvgDuring: loadavg().map((x) => +x.toFixed(2)) }; // the samples, so a tail is told from a shift, and the load as the seeks ended (a matched run compares both trees under it)
    }

    // Right arrow with nothing focused: -> playhead commit -> next frame, and -> that time's picture shown
    if (part("arrow")) {
    step("arrow steps");
    await tab.js("document.activeElement && document.activeElement.blur()");
    const stepFrame: number[] = [], stepPic: number[] = [];
    for (let i = 0; i < atLeast(15); i++) {
      const k = await B(tab, "B.inputs.length"), f = await B(tab, "B.frames.length");
      await key(tab, "ArrowRight", "ArrowRight", 39);
      await tab.until("step picture", `window.__b.inputs[${k}] && window.__b.inputs[${k}].frame !== null && window.__b.frames.slice(${f}).some(function(r){return r.reqStart>=window.__b.inputs[${k}].ts})`, 60_000);
      const r = await B(tab, `[B.inputs[${k}], B.frames.slice(${f}).filter(function(r){return r.reqStart>=B.inputs[${k}].ts})[0]]`);
      stepFrame.push(r[0]?.frame != null ? r[0].frame - r[0].ts : NaN); stepPic.push(r[1] ? r[1].at - r[0].ts : NaN);
      await sleep(100);
    }
    res.arrowStep = { toNextFrame: stat(stepFrame), toPicture: stat(stepPic) };
    }

    // scrub: press on the ruler, a move every 8 ms (about 125 Hz) for 1.5 s across the visible span, release
    const scrubOnce = async () => {
      // a blocked page records queued input late: the previous trial's release is in B before this one's indices are read
      await tab.until("input settled", "window.__b.up.length === window.__b.down.length", 120_000);
      rb = await ruler(tab);
      const a = rb.view0 + 10, b = Math.min(rb.view1, rb.x + rb.total * rb.pps) - 10, n = 188;
      const c = await B(tab, "[B.move.length,B.ph.length,B.frames.length,B.fetches.length,B.down.length,B.up.length]"), m1 = await metrics(tab);
      await mouse(tab, "mousePressed", a, rb.y);
      const s = performance.now();
      for (let i = 1; i <= n; i++) { const w = s + i * 8 - performance.now(); if (w > 1) await sleep(w); await mouse(tab, "mouseMoved", a + ((b - a) * i) / n, rb.y); }
      const sent = performance.now() - s;
      await mouse(tab, "mouseReleased", b, rb.y);
      const [down, up] = await B(tab, `[B.down[${c[4]}], B.up[${c[5]}]]`);
      await tab.until("scrub final picture", `window.__b.frames.slice(${c[2]}).some(function(r){return r.reqStart>=${up}})`, 60_000);
      await sleep(300);
      const m2 = await metrics(tab);
      const d = await B(tab, `{move:B.move.slice(${c[0]}),ph:B.ph.slice(${c[1]}),frames:B.frames.slice(${c[2]}),fetches:B.fetches.slice(${c[3]})}`);
      const w = rb.total * rb.pps, phLeft = (x: number) => 156 + Math.max(0, Math.min(w, x - rb.x));
      // a move's lag: until the playhead is drawn where that move, or a later one, put it
      const lag: number[] = d.move.map(([ts]: [number, number], i: number) => {
        const later = new Set(d.move.slice(i, i + 80).map((m: [number, number]) => Math.round(phLeft(m[1]) * 10)));
        const hit = d.ph.find(([at, l]: [number, number]) => at >= ts && later.has(Math.round(l * 10)));
        return hit ? hit[0] - ts : NaN;
      });
      const during = d.frames.filter((f: any) => f.at > down && f.at < up), fin = d.frames.find((f: any) => f.reqStart >= up);
      const marks = [down, ...during.map((f: any) => f.at), up], gaps = marks.slice(1).map((t: number, i: number) => t - marks[i]);
      const drag = d.fetches.filter((f: any) => f.start >= down && f.start < up);
      return { moves: d.move.length, moveHz: Math.round(d.move.length / (sent / 1000)), playheadLag: stat(lag), picturesDuringDrag: during.length, distinctTimes: new Set(during.map((f: any) => f.t)).size,
        pictureGap: stat(gaps), longestGapWithoutNewPicture: Math.round(Math.max(...gaps)), finalPicture: fin ? +(fin.at - up).toFixed(1) : null, finalScale: fin ? fin.scale : null,
        requestsDuringDrag: { started: drag.length, ok: drag.filter((f: any) => f.outcome === "ok").length, aborted: drag.filter((f: any) => f.outcome === "abort").length, failed: drag.filter((f: any) => f.outcome === "fail" || f.outcome === "error").length },
        work: delta(m1, m2) };
    };
    if (part("scrub")) {
    step("scrub");
    const scrubs: any[] = [];
    for (let i = 0; i < atLeast(5); i++) scrubs.push(await scrubOnce());
    res.scrub = { trials: scrubs.length, playheadLagP50: stat(scrubs.map((s) => s.playheadLag.p50 ?? NaN)), playheadLagP95: stat(scrubs.map((s) => s.playheadLag.p95 ?? NaN)),
      picturesDuringDrag: scrubs.map((s) => s.picturesDuringDrag), pictureGapP95: stat(scrubs.map((s) => s.pictureGap.p95 ?? NaN)), longestGap: stat(scrubs.map((s) => s.longestGapWithoutNewPicture)), finalPicture: stat(scrubs.map((s) => s.finalPicture ?? NaN)), samples: scrubs };
    }

    // zoom from the keyboard and the fit button: input -> commit -> next animation frame, and the DOM it leaves
    if (part("zoom")) {
    step("zoom");
    const zoom: any[] = [];
    for (const k of ["End", "Home", "End"] as const) {
      await tab.js(`$("zoom").focus()`);
      const i = await B(tab, "B.inputs.length");
      await key(tab, k, k, k === "End" ? 35 : 36);
      await tab.until("zoom commit", `window.__b.inputs[${i}] && window.__b.inputs[${i}].frame !== null`, 60_000);
      const r = await B(tab, `B.inputs[${i}]`);
      zoom.push({ key: k, toNextFrame: r?.frame != null ? +(r.frame - r.ts).toFixed(1) : null, ...(await domCounts(tab)) });
      await sleep(1000);
    }
    {
      const b = await tab.js(`(function(){var r=$("zfit").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`), i = await B(tab, "B.inputs.length");
      await click(tab, b[0], b[1]);
      await tab.until("fit commit", `window.__b.inputs[${i}] && window.__b.inputs[${i}].frame !== null`, 60_000);
      const r = await B(tab, `B.inputs[${i}]`);
      zoom.push({ key: "fit", toNextFrame: r?.frame != null ? +(r.frame - r.ts).toFixed(1) : null, ...(await domCounts(tab)) });
    }
    res.zoom = zoom;
    // back to a working zoom: the maximum for the audio fixture, else 80 px/s (Home is 1, each PageUp adds 10 to the slider)
    if (fx.zoomMax) await setZoomKey(tab, "End");
    else { await tab.js(`$("zoom").focus()`); await key(tab, "Home", "Home", 36); for (let i = 0; i < 8; i++) await key(tab, "PageUp", "PageUp", 33); await tab.js("document.activeElement.blur()"); }
    await sleep(1000);
    }

    // horizontal scroll: 40 wheel events of 200 px, 16 ms apart; the animation-frame intervals meanwhile
    if (part("scroll")) {
    step("scroll");
      const sb = await tab.js(`(function(){var r=$("scroll").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`);
      await tab.js("window.__fr=[];window.__frStop=false;(function f(t){window.__fr.push(t);if(!window.__frStop)requestAnimationFrame(f)})(performance.now())");
      const m1 = await metrics(tab);
      for (let i = 0; i < 40; i++) { await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: sb[0], y: sb[1], deltaX: 200, deltaY: 0 }, tab.sid); await sleep(16); }
      await sleep(300);
      await tab.js("window.__frStop=true");
      const m2 = await metrics(tab), fr = await tab.js("window.__fr") as number[], iv = fr.slice(1).map((t, i) => t - fr[i]);
      res.scroll = { frameInterval: stat(iv), framesOver50ms: iv.filter((x) => x > 50).length, scrollLeft: await tab.js(`$("scroll").scrollLeft`), work: delta(m1, m2), dom: await domCounts(tab) };
      await tab.js(`$("scroll").scrollLeft = 0`);
      await sleep(500);
    }

    // play: Play pressed -> the first video frame presented. Cold: a range not played yet (a fresh draft render); warm: the same range again right after
    // its Stop (interrupted repeat); completedCache: a range whose render had finished.
    // While it plays: what the page redraws in 2 s
    if (part("play") || part("longplay") || part("interact")) {
    const PLAY_MS = 300_000;
    /** the server's word on a job: its status now (a stopped Play may still render, unread, for a few seconds: ui.ts PLAY_LEFT_MS) */
    const jobStatus = (id: string) => tab.js(`fetch("/api/jobs/${id}").then(function(r){return r.json()}).then(function(j){return j.status||j.error&&j.error.code}, function(){return "unread"})`);
    /** waitDone: before the Stop, wait for the Play's job to have written the whole range (so the next Play of it is a cached file), not only 2 s.
     *  longMs: play on, to the range's end at the latest. Every Play also returns what it did after its first picture (play-metrics.ts playSummary) */
    const playOnce = async (x: number, waitDone = false, longMs = 0) => {
      rb = await ruler(tab);
      await seekAt(x, rb.y);
      const pb = await tab.js(`(function(){var r=$("play").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`), p = await B(tab, "B.playing.length"), d = await B(tab, "B.down.length"), j = await B(tab, "B.jobs.length");
      const ses = await B(tab, "B.sessions.length + B.sessionsCut");
      const m1 = await metrics(tab);
      await click(tab, pb[0], pb[1]);
      const down = await B(tab, `B.down[${d}]`);
      if (!(await tab.until("video presented", `window.__b.playing.length > ${p}`, PLAY_MS))) {
        // the draft still renders: cancel it on the server, so it neither holds the CPU nor starts playing during the next measurements
        const id = await B(tab, `B.jobs[${j}] && B.jobs[${j}].id`);
        const cancelled = id ? await tab.js(`fetch("/api/jobs/${id}/cancel",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}).then(function(r){return r.status})`) : null;
        await tab.until("play button back", `$("play").textContent === "Play"`, 60_000);
        return { toFirstPresented: null, timedOutMs: PLAY_MS, job: id, cancelStatus: cancelled };
      }
      const r = await B(tab, `B.playing[${p}]`), answer = await B(tab, `B.jobs[${j}]`);
      rangeFrom = answer ? Math.round(answer.start * fps) / fps : undefined; // the server renders from the frame the asked start rounds to (ui.ts render)
      // what the server answered the Play with: a finished file (cache), the same range still rendering (joined), or a new render
      const source = !answer ? "unknown" : answer.status === "done" ? "cached" : answer.joined ? "joined" : "new";
      const c0 = await B(tab, "[B.lanesMut, B.ph.length, B.mut, B.waiting]"), m2 = await metrics(tab);
      await sleep(2000);
      const c1 = await B(tab, "[B.lanesMut, B.ph.length, B.mut, B.waiting]"), m3 = await metrics(tab);
      const rendered = waitDone && answer ? await tab.until("play rendered", `fetch("/api/jobs/${answer.id}").then(function(r){return r.json()}).then(function(j){return j.status === "done"})`, PLAY_MS) : undefined;
      const ended = longMs ? await tab.until("long play", `$("video").ended || $("video").style.display === "none"`, longMs) : undefined;
      if (await tab.js(`$("video").style.display !== "none"`)) { await B(tab, "B.sample()"); await click(tab, pb[0], pb[1]); }
      await tab.until("stopped", `$("video").paused && $("video").style.display === "none"`, 10_000);
      const afterStop = answer ? await jobStatus(answer.id) : null;
      await sleep(500);
      // the sessions this Play opened: a stream that ended early and the finished file after it are two (jobs.ts startVideo)
      const sessions: Session[] = await B(tab, `B.sessions.slice(Math.max(0, ${ses} - B.sessionsCut))`);
      return { toFirstPresented: Math.round(r.cb - down), source, range: answer ? [answer.start, answer.end] : null, progressAtAnswer: answer?.progress ?? null, jobAfterStop: afterStop, ...(waitDone ? { renderedBeforeStop: rendered } : {}),
        prepareWork: delta(m1, m2), during2s: { playheadUpdates: c1[1] - c0[1], laneMutations: c1[0] - c0[0], allMutations: c1[2] - c0[2], stalls: c1[3] - c0[3], work: delta(m2, m3) },
        // reachedEnd: the video's own ended event, not a Play that stopped for another reason (an error, a timeout)
        ...(longMs ? { reachedEnd: !!ended && sessions.some((s) => s.ended !== null) } : {}), sustained: sessions.map((s) => playSummary(s, fps)), ...(fx.av ? { av: avOf(sessions) } : {}) };
    };
    /** Play from x (a ruler click first) or from where the playhead is (null): the press -> the first picture presented, and what the server answered */
    const playStart = async (x: number | null) => {
      if (x !== null) { rb = await ruler(tab); await seekAt(x, rb.y); }
      const pb = await tab.js(`(function(){var r=$("play").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`), p = await B(tab, "B.playing.length"), d = await B(tab, "B.down.length"), j = await B(tab, "B.jobs.length");
      await click(tab, pb[0], pb[1]);
      const down = await B(tab, `B.down[${d}]`);
      if (!(await tab.until("video presented", `window.__b.playing.length > ${p}`, PLAY_MS))) return { toFirstPresented: null, timedOutMs: PLAY_MS };
      const r = await B(tab, `B.playing[${p}]`), answer = await B(tab, `B.jobs[${j}]`);
      return { toFirstPresented: Math.round(r.cb - down), source: !answer ? "unknown" : answer.status === "done" ? "cached" : answer.joined ? "joined" : "new", range: answer ? [answer.start, answer.end] : null };
    };
    rb = await ruler(tab);
    const fps = pj.settings.fps as number;
    /** the A/V fixture's flashes as the page presented them: the media time of each picture whose luma rose past 200, against the 0.5 s schedule
     *  (media time 0 is the Play's start); expected = the schedule's flashes inside the media the session presented */
    const avOf = (sessions: Session[]) => sessions.filter((s) => s.frames.length).map((s) => {
      const from = s.frames[0][1], to = s.frames[s.frames.length - 1][1], lum = s.luma;
      const lit = s.frames.filter((_, i) => lum[i] >= 200 && !(lum[i - 1] >= 200)).map((f) => f[1]);
      const phase = (((-(rangeFrom ?? 0)) % AV_PERIOD) + AV_PERIOD) % AV_PERIOD, h = 0.5 / fps, expected = Math.floor((to + h - phase) / AV_PERIOD) - Math.ceil((from - h - phase) / AV_PERIOD) + 1; // schedule points within half a frame of the media presented
      // audible: each click's page time at the output (the tap) against the nearest flash's expected display time, within half a period; > 0: the sound is late
      const shownAt = s.frames.filter((_, i) => lum[i] >= 200 && !(lum[i - 1] >= 200)).map((f) => f[3]), clicks = s.clicks ?? [];
      return { src: s.src, flashesSeen: lit.length, flashesExpected: expected, scheduleErrorMs: stat(scheduleError(lit, AV_PERIOD, phase).map((e) => Math.abs(e) * 1000)), unreadLuma: lum.filter((x) => x < 0).length,
        audible: { clicksHeard: clicks.length, clickAfterFlashMs: pairNearest(shownAt, clicks.map((c) => c[0]), (AV_PERIOD * 1000) / 2), outputLatencyMs: clicks.length ? +(clicks[0][2] * 1000).toFixed(1) : null, baseLatencyMs: clicks.length ? +(clicks[0][3] * 1000).toFixed(1) : null } };
    });
    let rangeFrom: number | undefined;
    if (part("play")) {
    step("play");
    // cold starts: the first three as before, then spread by the golden ratio over 5-95% of the view (each a range not played yet)
    const xs = Array.from({ length: Math.max(3, PLAYS) }, (_, i) => i < 3 ? [0.05, 0.3, 0.55][i] : 0.05 + 0.9 * ((i * 0.618034) % 1)).map((f) => rb.view0 + span() * f), cold: any[] = [], warmP: any[] = [], done: any[] = [];
    const repeats = Math.max(3, PLAYS);
    // after a timeout the rest of the trials are not run: each would wait out the same render
    for (const x of xs) { cold.push(await playOnce(x)); if (cold.at(-1).timedOutMs) break; }
    // warm (the baseline's procedure, kept): the last cold range again, right after its Stop, three times; each is labelled with what the server answered
    // (a range whose render a Stop left unfinished is joined while it still runs, else rendered anew; a finished one is its cached file)
    if (!cold.some((c) => c.timedOutMs)) for (let i = 0; i < repeats; i++) warmP.push(await playOnce(xs[2]));
    // completed cache: a range played until its render has written all of it, then played again three times: each answer must be the cached file
    if (!cold.some((c) => c.timedOutMs)) { await playOnce(xs[1], true); for (let i = 0; i < repeats; i++) done.push(await playOnce(xs[1])); }
    const by = (xs: any[], s: string) => xs.filter((c) => c.source === s).map((c) => c.toFirstPresented);
    res.play = { cold: { ...stat(cold.map((c) => c.toFirstPresented ?? NaN)), raw: cold.map((c) => c.toFirstPresented ?? null), loadAvgDuring: loadavg().map((x) => +x.toFixed(2)) }, warm: stat(warmP.map((c) => c.toFirstPresented ?? NaN)),
      warmBySource: Object.fromEntries(["cached", "joined", "new", "unknown"].map((s) => [s, stat(by(warmP, s))]).filter(([, v]: any) => v.n)),
      completedCache: stat(done.map((c) => c.toFirstPresented ?? NaN)), completedCacheSources: done.map((c) => c.source),
      timedOut: cold.filter((c) => c.timedOutMs).length, samplesCold: cold, samplesWarm: warmP, samplesCompleted: done,
      // after the first picture, every Play of the three kinds: stalls (waiting until the next picture), presentation gaps, pictures skipped, buffered headroom
      sustained: { cold: sustainedOf(cold.flatMap((c) => c.sustained ?? [])), warm: sustainedOf(warmP.flatMap((c) => c.sustained ?? [])), completedCache: sustainedOf(done.flatMap((c) => c.sustained ?? [])) } };
    }

    // long play: the range [0, --long-seconds) (an out mark, the page's o key; the whole timeline when shorter), played to its end: a new render streamed
    // while it plays, then the same range from its finished file. Every second: the page's heap, the server's process tree, the preview and media caches' bytes.
    // The out mark stays for the parts after this one (memory, concurrent), which neither play nor read it
    if (part("longplay")) {
    step("long play");
    const LONG_S = Number(arg("--long-seconds") ?? 30);
    if (!(LONG_S > 0 && LONG_S <= 600)) throw new Error(`--long-seconds must be in (0, 600], got ${LONG_S}`);
    const b = await tab.js(`(function(){var r=$("zfit").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`);
    await click(tab, b[0], b[1]);
    await sleep(1000);
    rb = await ruler(tab);
    const longEnd = Math.min(LONG_S, rb.total), t0x = rb.x + 0.5; // half a pixel inside the ruler's left edge: time 0 once snapped to a frame
    if (longEnd < rb.total) { await seekAt(rb.x + longEnd * rb.pps, rb.y); await tab.js("document.activeElement && document.activeElement.blur()"); await key(tab, "o", "KeyO", 79); }
    const trend: any[] = [], t0 = performance.now();
    let sampling = true;
    const sampler = (async () => {
      while (sampling && trend.length < 1200) {
        const m = await metrics(tab).catch(() => null);
        trend.push({ s: +((performance.now() - t0) / 1000).toFixed(1), jsHeapMB: m ? +(m.JSHeapUsedSize / 2 ** 20).toFixed(1) : null, serverTreeRssMB: treeRss(srv.ch.pid!),
          previewMB: +(dirBytes(join(dir, "previews")) / 2 ** 20).toFixed(1), cacheMB: +(dirBytes(process.env.AGENTCUT_CACHE!) / 2 ** 20).toFixed(1) });
        await sleep(1000);
      }
    })();
    const runs: any[] = [];
    try {
      runs.push({ kind: "new", ...(await playOnce(t0x, false, longEnd * 1000 + PLAY_MS)) }); // the first Play renders it while it plays
      // only a range played to its end has a finished file; a stopped one is cancelled once nobody reads it (ui.ts PLAY_LEFT_MS), so a second Play is no cache
      if (runs[0].reachedEnd) runs.push({ kind: "completedCache", ...(await playOnce(t0x, false, longEnd * 1000 + 10_000)) });
    } finally { sampling = false; await sampler; }
    res.longPlay = { seconds: longEnd, runs, sustained: Object.fromEntries(runs.map((r) => [r.kind, sustainedOf(r.sustained ?? [])])), trend,
      // the A/V fixture: the finished play file itself, its flashes (luma) against its clicks (sound onsets), each paired within half a period
      ...(fx.av ? { avFile: fileAv(dir) } : {}) };
    }

    // interaction while playing, each cycle from a seek to a place not played yet (a seek stops a Play: viewer.tsx seek), then:
    //   play 1 s; L (twice the rate) 1 s; J (backwards: the still picture walked back, frame.ts) 1 s; K; and every third cycle an outside write while it
    //   plays (it must play on, showing what it showed: jobs.ts playRevision), then Play again (the new revision: a new render).
    // Positions: golden-ratio steps from 0.11 of the view, the same at any --play-samples
    if (part("interact")) {
    step("interact");
    await tab.js("document.activeElement && document.activeElement.blur()");
    const keyOf = (k: string) => key(tab, k, "Key" + k.toUpperCase(), k.toUpperCase().charCodeAt(0));
    const title = (pj.tracks.find((t: any) => t.clips.some((c: any) => c.type === "text" || c.text !== undefined))?.clips.find((c: any) => c.text !== undefined) ?? null)?.id as string | undefined;
    const window1s = async () => {
      const c = await B(tab, "[B.ph.length, B.frames.length, B.fetches.length]");
      await sleep(1000);
      const d = await B(tab, `{ph:B.ph.slice(${c[0]}),frames:B.frames.slice(${c[1]}),fetches:B.fetches.slice(${c[2]})}`);
      const phGaps = d.ph.slice(1).map((x: number[], i: number) => x[0] - d.ph[i][0]), picGaps = d.frames.slice(1).map((x: any, i: number) => x.at - d.frames[i].at);
      return { playheadUpdates: d.ph.length, playheadGap: stat(phGaps), stills: d.frames.length, stillGap: stat(picGaps), stillLatency: stat(d.frames.map((f: any) => f.reqStart === null ? NaN : f.at - f.reqStart)),
        fetches: d.fetches.length, aborted: d.fetches.filter((f: any) => f.outcome === "abort").length };
    };
    const cycles: any[] = [], n = Math.max(6, PLAYS);
    for (let i = 0; i < n; i++) {
      const cy: any = { i };
      const r0 = await playStart(rb.view0 + span() * (0.11 + 0.8 * ((i * 0.618034) % 1)));
      cy.seekThenPlay = r0;
      if (r0.toFirstPresented === null) { cycles.push(cy); break; }
      cy.play1s = await window1s();
      // L: the rate doubles on the playing video; its pictures and stalls go on in the same session
      const ses = await B(tab, "B.sessions.length + B.sessionsCut");
      await keyOf("l"); cy.rateAfterL = await tab.js(`$("video").playbackRate`);
      cy.fast1s = await window1s();
      if (title && i % 3 === 2) { // an outside write while it plays: the Play must go on
        const rv = (await applyLatest(dir, [{ op: "update_clip", id: title, set: { text: "During play " + i } }], { author: "bench" })).revision;
        const shown = await tab.until(`rev ${rv}`, `window.__b.rev.some(function(r){return r[1].indexOf("rev ${rv} ")===0})`, 20_000);
        cy.editDuringPlay = { revision: rv, shown, stillPlaying: await tab.js(`!$("video").paused && $("video").style.display !== "none"`) };
      }
      await B(tab, "B.sample()");
      const sessions: Session[] = await B(tab, `B.sessions.slice(Math.max(0, ${ses} - 1 - B.sessionsCut))`);
      // J: Play stops and the still picture walks back
      await keyOf("j");
      cy.reverse1s = { reverse: await tab.js("document.getElementById('vrate') ? document.getElementById('vrate').textContent : null"), ...(await window1s()) };
      await keyOf("k");
      await tab.until("stopped", `$("video").paused && $("video").style.display === "none"`, 10_000);
      cy.sustained = sessions.map((s) => playSummary(s, fps));
      if (cy.editDuringPlay) { // Play again where it stopped: the new revision, then K
        cy.afterEdit = await playStart(null);
        await keyOf("k");
        await tab.until("stopped", `$("video").paused && $("video").style.display === "none"`, 10_000);
      }
      cycles.push(cy);
      await tab.until("settled", "window.__b.up.length === window.__b.down.length", 30_000);
    }
    const all = (f: (c: any) => any) => cycles.map(f).filter((x) => x !== undefined);
    res.interact = { cycles: cycles.length, seekThenPlay: stat(all((c) => c.seekThenPlay.toFirstPresented ?? NaN)), seekThenPlaySources: all((c) => c.seekThenPlay.source),
      afterEdit: stat(all((c) => c.afterEdit ? c.afterEdit.toFirstPresented ?? NaN : undefined)), afterEditSources: all((c) => c.afterEdit?.source),
      editsKeptPlaying: all((c) => c.editDuringPlay?.stillPlaying), rateAfterL: all((c) => c.rateAfterL),
      sustained: sustainedOf(cycles.flatMap((c) => c.sustained ?? [])),
      playing1s: { playheadUpdates: stat(all((c) => c.play1s?.playheadUpdates ?? NaN)), playheadGapP95: stat(all((c) => c.play1s?.playheadGap.p95 ?? NaN)) },
      fast1s: { playheadUpdates: stat(all((c) => c.fast1s?.playheadUpdates ?? NaN)), playheadGapP95: stat(all((c) => c.fast1s?.playheadGap.p95 ?? NaN)) },
      reverse1s: { stills: stat(all((c) => c.reverse1s?.stills ?? NaN)), stillGapP95: stat(all((c) => c.reverse1s?.stillGap.p95 ?? NaN)), stillLatencyP95: stat(all((c) => c.reverse1s?.stillLatency.p95 ?? NaN)), aborted: all((c) => c.reverse1s?.aborted) },
      samples: cycles };
    }
    }

    // memory trend: after each round of two scrubs, a GC, then the page's heap, nodes, listeners and the server's process tree
    if (part("memory") && part("scrub")) {
    step("memory trend");
    const trend: any[] = [];
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 2; i++) await scrubOnce();
      await cdp("HeapProfiler.collectGarbage", {}, tab.sid);
      const m = await metrics(tab);
      trend.push({ round, jsHeapMB: +(m.JSHeapUsedSize / 2 ** 20).toFixed(1), nodes: m.Nodes, listeners: m.JSEventListeners, serverTreeRssMB: treeRss(srv.ch.pid!) });
    }
    res.memoryTrend = trend;
    }
    if (fx.concurrent && part("concurrent")) { step("concurrent"); res.concurrent = await concurrent(dir, srv.url, tab); }
    res.longTasks = await B(tab, "{count:B.long.length,totalMs:Math.round(B.long.reduce(function(s,l){return s+l[1]},0)),max:Math.round(Math.max.apply(null,B.long.map(function(l){return l[1]}).concat([0])))}");
    res.eventTiming = await B(tab, "(function(){var by={};B.ev.forEach(function(e){(by[e[0]]=by[e[0]]||[]).push(e[2])});var o={};for(var k in by){var s=by[k].sort(function(a,b){return a-b});o[k]={n:s.length,p50:s[Math.ceil(.5*s.length)-1],p95:s[Math.ceil(.95*s.length)-1],max:s[s.length-1]}}return o})()");
    const by: Record<string, Record<string, number>> = {};
    for (const r of net.values()) if (r.sid === tab.sid) { const k = (by[r.kind] ??= {}); k.sent = (k.sent ?? 0) + 1; k[r.done ?? "open"] = (k[r.done ?? "open"] ?? 0) + 1; }
    res.requests = by;
  } finally {
    await cdp("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    await stopServer(srv.ch);
  }
  return res;
}

// A second tab and an outside writer (an agent's apply) on the same project: each write -> the new revision shown in both tabs, while tab 1 selects clips.
async function concurrent(dir: string, url: string, tab: Tab) {
  const other = await openTab();
  try {
    await cdp("Page.navigate", { url }, other.sid);
    await other.until("second tab", `$("rev").textContent.indexOf("rev ") === 0`, 60_000);
    await cdp("Page.bringToFront", {}, tab.sid); // the tab being clicked is the foreground one: a background tab gets no animation frames
    const title = JSON.parse(readFileSync(join(dir, "project.json"), "utf8")).tracks.find((t: any) => t.id === "text").clips[0].id;
    const o1 = await tab.js("performance.timeOrigin"), o2 = await other.js("performance.timeOrigin");
    const vis = await visibleClips(tab), shown1: number[] = [], shown2: number[] = [], sel: number[] = [];
    for (let i = 0; i < 15; i++) {
      const r = await applyLatest(dir, [{ op: "update_clip", id: title, set: { text: "Edit " + i } }], { author: "bench" }), at = performance.timeOrigin + performance.now(), rev = r.revision;
      const [, x, y] = vis[i % vis.length], k = await B(tab, "B.inputs.length");
      await click(tab, x, y);
      const seen = (t: Tab) => t.until(`rev ${rev}`, `window.__b.rev.some(function(r){return r[1].indexOf("rev ${rev} ")===0})`, 20_000);
      const ok1 = await seen(tab), ok2 = await seen(other);
      await tab.until("selected", `window.__b.inputs[${k}] && window.__b.inputs[${k}].frame !== null`, 10_000);
      const when = (t: Tab) => B(t, `(B.rev.filter(function(r){return r[1].indexOf("rev ${rev} ")===0})[0]||[NaN])[0]`);
      shown1.push(ok1 ? o1 + (await when(tab)) - at : NaN); shown2.push(ok2 ? o2 + (await when(other)) - at : NaN);
      const s = await B(tab, `B.inputs[${k}]`); sel.push(s?.frame != null ? s.frame - s.ts : NaN);
      await sleep(400);
    }
    return { writes: 15, revisionShownTab1: stat(shown1), revisionShownTab2: stat(shown2), selectionDuringWrites: stat(sel),
      note: "from the outside apply's return to the page's DOM showing that revision (tab 1 in front, tab 2 a background tab); the server polls project.json every 150 ms (watchFile), so up to that much is the server's" };
  } finally { await cdp("Target.closeTarget", { targetId: other.targetId }).catch(() => {}); }
}

/** the current layout: the small project in English and Vietnamese at a narrow window, a laptop, a desktop and a large desktop */
async function layouts() {
  const srv = await startServer(join(tmp, "small")), tab = await openTab();
  try {
    await cdp("Page.navigate", { url: srv.url }, tab.sid);
    await tab.until("page", `$("rev").textContent.indexOf("rev ") === 0 && window.__b.frames.length > 0`, 60_000);
    const got: any[] = [];
    for (const lang of ["en", "vi"]) {
      await tab.js(`$("lang").querySelector('[data-value="${lang}"]').click()`);
      for (const [w, h] of [[800, 700], [1280, 800], [1440, 900], [1920, 1080]]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, tab.sid);
        await sleep(1200);
        await shot(tab, `layout-${lang}-${w}`);
        got.push({ lang, w, h, overflowX: await tab.js("document.documentElement.scrollWidth > innerWidth"), timelineHeight: await tab.js(`Math.round($("tl").getBoundingClientRect().height)`), viewerHeight: await tab.js(`Math.round($("stage").getBoundingClientRect().height)`) });
      }
    }
    await tab.js(`$("lang").querySelector('[data-value="en"]').click()`);
    return got;
  } finally { await cdp("Target.closeTarget", { targetId: tab.targetId }).catch(() => {}); await stopServer(srv.ch); }
}

const results: any = { fixtures: {} };
try {
  const wsUrl = await new Promise<string>((ok, fail) => {
    let err = "";
    const to = setTimeout(() => fail(new Error(`Chrome did not start: ${err}`)), 20_000);
    chrome.stderr!.on("data", (c) => { err += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) { clearTimeout(to); ok(m[1]); } });
  });
  ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => { ws!.onopen = ok; ws!.onerror = fail; });
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id)!; pending.delete(msg.id); msg.error ? p.fail(new Error(JSON.stringify(msg.error))) : p.ok(msg.result); }
    else if (msg.method === "Network.requestWillBeSent") net.set(msg.params.requestId, { sid: msg.sessionId, kind: kindOf(msg.params.request.url) });
    else if (msg.method === "Network.loadingFinished") { const r = net.get(msg.params.requestId); if (r) r.done = "finished"; }
    else if (msg.method === "Network.loadingFailed") { const r = net.get(msg.params.requestId); if (r) r.done = msg.params.canceled ? "canceled" : "failed"; }
  };
  const git = (a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" }).stdout.trim();
  results.machine = { cpu: cpus()[0]?.model, cores: cpus().length, memGB: Math.round(totalmem() / 2 ** 30), os: `${process.platform} ${spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim()}`,
    chrome: spawnSync(CHROME, ["--version"], { encoding: "utf8" }).stdout.trim(), bun: Bun.version, ffmpeg: spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).stdout.split("\n")[0],
    commit: git(["rev-parse", "--short", "HEAD"]), changedFiles: git(["status", "--porcelain"]).split("\n").filter(Boolean) };
  results.methodology = "headless Chrome (--disable-gpu) at 1440x900, DPR 1, under sandbox-exec; the server a separate agentcut ui process; input through CDP Input.dispatch*; " +
    "page clock: the input's event timeStamp -> its first DOM commit (MutationObserver) -> the next requestAnimationFrame; a picture = the load of #frame with the request it came from; " +
    "play = Play press -> the first frame presented (requestVideoFrameCallback); percentiles nearest-rank over the n shown; heap after HeapProfiler.collectGarbage; synthetic lab input, not field INP; one machine, not a gate";
  for (const fx of FIXTURES) {
    results.fixtures[fx.name] = await measureFixture(fx).catch((e) => ({ error: String(e?.stack ?? e) }));
    writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
  }
  if (want("small") && part("layout")) results.layouts = await layouts().catch((e) => ({ error: String(e) }));
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, (k, v) => (["samples", "samplesCold", "samplesWarm", "samplesCompleted", "runs", "trend"].includes(k) ? undefined : v), 1));
  console.log(`results: ${join(out, "results.json")}`);
} finally {
  ws?.close();
  chrome.kill();
  await Promise.race([exited, sleep(5000)]);
  if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill("SIGKILL"); await Promise.race([exited, sleep(5000)]); }
  if (!process.argv.includes("--keep")) await removeTmp(tmp);
}
