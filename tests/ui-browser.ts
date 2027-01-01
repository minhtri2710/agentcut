// Web UI in a real browser: headless Chrome driven over the DevTools Protocol (no npm deps). Loads the page, checks the
// timeline, edits a clip in the inspector, edits keyframes, opens / expands / regroups a compound, and checks that every
// edit landed in project.json. Fails (exit 1) when Chrome is not found: there is no skip, so a lane without Chrome is red.
// The page is a bundle with no globals: the rows read what a person sees (the DOM) and what is on disk, never the page's variables.
// Run: bun tests/ui-browser.ts [--keep]   (needs ffmpeg; CHROME=/path/to/chrome is the only binary tried when set)
// Chrome only ever starts through tests/chrome.ts, inside its sandbox-exec containment (no update helper, no network but loopback); on a host
// that cannot give that containment this suite fails rather than starting Chrome uncontained.
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { toLinear } from "../src/color.ts";
import { EXEC_DENY, SANDBOX_EXEC, accountHome, bundledUpdaterHelpers, chromeHint, containOrExit, launchChrome, refusedAtOnce, resolveChrome } from "./chrome.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, sleep, undoLatest, until } from "./harness.ts";
import { resolve as resolved } from "../src/model.ts";
import { t } from "../src/ui/i18n.ts";
import { record } from "../scripts/zoom-recordings.ts";
import { transcriptFile } from "../src/catalog.ts";

const CHROME = resolveChrome();
if (!CHROME || !existsSync(CHROME)) {
  console.error(`FAILED: ui-browser: Chrome not found (${chromeHint()})`);
  process.exit(1);
}

// fills a project's undo stack to its cap with copies of its newest entry, named as newer ones; returns them, for the caller to delete.
// The next write deletes the stack's real oldest entry, which deleting the fillers does not bring back.
const fillUndo = (dir: string) => {
  const undoDir = join(dir, ".agentcut", "history", "undo"), top = readdirSync(undoDir).sort().at(-1)!, fillers: string[] = [];
  for (let n = BigInt(top.slice(0, -5)), i = readdirSync(undoDir).length; i < MAX_HISTORY; i++) { const f = join(undoDir, `${(++n).toString().padStart(19, "0")}.json`); copyFileSync(join(undoDir, top), f); fillers.push(f); }
  return fillers;
};
// the page's message for a write at revision rev that deleted 1 entry (errorsRemain, when the fixture has errors, goes between the two)
const droppedMsg = (rev: number) => `$("msg").textContent.startsWith(${JSON.stringify(t("applied", rev))}) && $("msg").textContent.endsWith(${JSON.stringify(t("historyDropped", 1))})`;

const tmp = makeTmp("uib");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
mkdirSync(join(tmp, "cache", "models", "u2netp"), { recursive: true }); writeFileSync(join(tmp, "cache", "models", "u2netp", "u2netp.onnx"), ""); // the default matte model is cached
const api = await import("./author-api.ts");
// the page's own writes carry the revision it shows; the fixtures the rows set up from outside are not about concurrency: a write reads the project's revision (info) and applies at it
const { startUi } = await import("../src/ui.ts");
const { MAX_HISTORY } = await import("../src/project.ts"); // after AGENTCUT_CACHE: project.ts loads fonts.ts, which reads it
const dir = join(tmp, "proj"), media = join(tmp, "media");
mkdirSync(media);
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", join(media, "a.mp4"));
ff("-f", "lavfi", "-i", "mandelbrot=size=320x240", "-frames:v", "1", join(media, "p.jpg"));
api.create(dir, { preset: "square" });
await applyLatest(dir, [
  { op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 2 },
  { op: "add_clip", track: "main", src: join(media, "p.jpg"), duration: 1.5 },
  { op: "add_clip", track: "main", src: join(media, "a.mp4"), in: 1, duration: 1.5 },
  { op: "add_clip", track: "text", text: "Hello", at: 0.2, duration: 1.5, preset: "title_bold" },
  { op: "set_keyframes", id: "img1", prop: "scale", keyframes: [[0, 1], [1.5, 1.3, "ease_out"]] },
  { op: "make_compound", ids: ["main#1", "main#2"], name: "tail" },
]);
const load = () => JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
const clipIn = (tl: any, id: string) => tl.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === id);
const cmpId = load().tracks.find((t: any) => t.id === "main").clips[1].id as string;

// ---------------------------------------------------------------- browser
const ui = await startUi(dir, { port: 0, soundTurnMs: 0 }); // one round of measuring a search, so that a folder of more takes several
const profile = containOrExit(tmp, "ui-browser");
console.log("containment profile");
{
  // Stand-ins are scripts, not copies of a system binary (one inside an app folder is killed by the code-signing check). Each path matches exactly one exec pattern.
  const root = join(tmp, "standin"), at = (p: string) => { const f = join(root, p); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "#!/bin/sh\nexit 0\n"); chmodSync(f, 0o755); return f; };
  const updaters = ["GoogleUpdater.app/Contents/MacOS/GoogleUpdater", "Keystone/payload", "Helpers/ksadmin", "bin/launchctl"].map(at), plain = at("bin/probe");
  const free = (f: string) => spawnSync(f, { encoding: "utf8", timeout: 20_000 }), held = (f: string) => spawnSync(SANDBOX_EXEC, ["-f", profile, f], { encoding: "utf8", timeout: 20_000 });
  check("an executable that is not an update helper runs under the profile", held(plain).status === 0, held(plain));
  check("stand-ins for the update helper, the update service, its admin tool and launchctl run when no profile is applied (so the refusal below is the profile's)", updaters.every((f) => free(f).status === 0), updaters.map((f) => free(f).status));
  const refused = updaters.map(held);
  check("  and every one of them is refused under the profile", refused.every((r) => r.status !== 0 && /not permitted/i.test(r.stderr)), refused.map((r) => [r.status, r.stderr.slice(0, 120)]));
  const helpers = bundledUpdaterHelpers(CHROME);
  check("the update helper that ships inside this Chrome is found, and the profile's exec pattern matches its path",
    helpers.length > 0 && helpers.every((h) => EXEC_DENY.some((r) => new RegExp(r).test(h))), helpers.length ? helpers : "this Chrome has no bundled update helper: there is nothing for the pattern to be checked against, so the suite stays red instead of passing without that check");
  check("the browser's own executable is not matched by the exec pattern", !EXEC_DENY.some((r) => new RegExp(r).test(CHROME)), CHROME);
  // a child with HOME set at spawn (this suite itself may run under a fake HOME): the write denies still name the account's home
  const fakeHome = join(tmp, "not-the-home"), script = join(tmp, "profile-probe.ts"), real = accountHome();
  writeFileSync(script, `import { profileText } from ${JSON.stringify(resolve(import.meta.dir, "chrome.ts"))};\nprocess.stdout.write(profileText());\n`);
  const child = spawnSync(process.execPath, ["--no-install", script], { env: { ...process.env, HOME: fakeHome }, encoding: "utf8", timeout: 30_000 });
  check("the write denies name the account's home even when HOME is something else", child.status === 0 && fakeHome !== real && child.stdout.includes(`(subpath "${real}/Library/Google")`) && child.stdout.includes(`(subpath "${real}/Library/LaunchAgents")`) && !child.stdout.includes(fakeHome),
    { status: child.status, real, err: child.stderr.slice(0, 200) });
}
// --disable-renderer-backgrounding: Chrome gives a hidden tab's process a background priority. With the host full of background work such a tab was
// observed to hear its event stream after 53 s, the shown tab after 2 s, so a row that watches a hidden tab timed out on the scheduler, not on the page
const chrome = launchChrome(CHROME, profile, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(tmp, "chrome")}`, "--no-first-run", "--use-mock-keychain", "--password-store=basic",
  "--no-default-browser-check", "--disable-renderer-backgrounding", "--disable-gpu", "--window-size=1440,900", "about:blank"]);
const exited = new Promise<void>((ok) => chrome.once("close", () => ok()));
console.log(`chrome pid ${chrome.pid}`);
let ws: WebSocket | undefined, sessionId = "", seq = 0;
const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
const consoleErrors: string[] = [];
const netUrl = new Map<string, string>(), netError = new Map<string, string>(); // request id -> url, and url -> the network error the browser reported
const cdp = (method: string, params: object = {}, session?: string) => new Promise<any>((ok, fail) => {
  const id = ++seq, to = setTimeout(() => { pending.delete(id); fail(new Error(`${method}: no answer from Chrome in 60 s`)); }, 60_000); // a browser whose helpers died never answers
  pending.set(id, { ok: (v) => { clearTimeout(to); ok(v); }, fail: (e) => { clearTimeout(to); fail(e); } }); ws!.send(JSON.stringify({ id, method, params, sessionId: session }));
});
const page = (method: string, params: object = {}) => cdp(method, params, sessionId);
const js = async (expr: string) => {
  const r = await page("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
/** polls the page expression `expr` until it is truthy or `ms` have passed; a timeout names `what` */
const dumpTrace = async (why: string, sess = sessionId, base = ui.url) => { // on a failure: what the page saw (SSE events, requests) and what the server says now, so the cause is read, not guessed
  try {
    const r = await cdp("Runtime.evaluate", { expression: "JSON.stringify({now: Math.round(performance.now()), inflight: window.__frameInflight, trace: (window.__trace || []).slice(-60)})", returnByValue: true }, sess);
    const srv = await Promise.all(["api/chat", "api/jobs"].map((p) => fetch(base + p).then((x) => x.text()).then((x) => x.slice(0, 400)).catch((e) => String(e))));
    console.log("    TRACE[" + why + "] page " + r.result?.value + " server " + JSON.stringify(srv));
  } catch (e) { console.log("    TRACE failed: " + e); }
};
const untilPage = async (what: string, expr: string, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await js(expr)) return true; } catch { /* page not ready */ } await sleep(80); }
  console.log(`    (timed out waiting for ${what})`); await dumpTrace("timeout " + what);
  return false;
};
/** reloads the page and waits for the new document, its event stream open and its state delivered. location.reload() returns while the old document still
 *  answers, and that one can already meet what a row waits for; so it is marked, and only a page without the mark counts. (run, wait: another page's own) */
const reload = async (run: (expr: string) => Promise<any> = js, wait: (what: string, expr: string) => Promise<boolean> = untilPage) => {
  await run(`window.__beforeReload = true; location.reload()`);
  if (!(await wait("the reloaded page's first state", `!window.__beforeReload && (window.__trace || []).some(function (e) { return e[1] === "sse-state"; })`))) throw new Error("the page did not come back from a reload");
};
const untilFile = async (fn: (tl: any) => unknown, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn(load())) return true; await sleep(80); }
  console.log("    (timed out waiting for project.json: " + String(fn).slice(0, 110) + ")"); await dumpTrace("file");
  return false;
};
/** waits out an entrance (a running animation that ends, on the element or around it: a dialog travels and scales in), so the point measured is the point pressed */
const still = (el: string) => js(`Promise.allSettled(document.getAnimations().filter(function (a) { var n = ${el}, to = a.effect && a.effect.target; return a.playState === "running" && isFinite(a.effect.getComputedTiming().endTime) && !!to && to.contains(n); }).map(function (a) { return a.finished; })).then(function () { return true; })`);
/** real mouse input at the centre of the element (or of a point inside it), scrolled into view first as a person would (focusable lane headers let Tab scroll the timeline) */
const click = async (sel: string, o: { dx?: number; shift?: boolean; count?: number } = {}) => {
  await still(`document.querySelector(${JSON.stringify(sel)})`);
  const b = await js(`(function(){var n=document.querySelector(${JSON.stringify(sel)}); n.scrollIntoView({block:"nearest"}); var r=n.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  const x = b.x + (o.dx ?? 0), modifiers = o.shift ? 8 : 0;
  for (let n = 1; n <= (o.count ?? 1); n++) {
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x, y: b.y, button: "left", clickCount: n, modifiers });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: b.y, button: "left", clickCount: n, modifiers });
  }
};
/** one real key press (key events through the browser's input pipeline, so focus-visible and native activation behave as for a person) */
const press = async (key: string, code: string, vk: number, text?: string, modifiers = 0) => {
  await page("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
  await page("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
};
const SPACE = () => press(" ", "Space", 32, " "), ENTER = () => press("Enter", "Enter", 13, "\r");
/** a synthetic keydown of key on the focused element (never trusted, so the browser runs no Back/Forward or delete for it) with each of Alt, Cmd, Ctrl: whether the page cancelled it */
const modKey = (key: string) => js(`["altKey", "metaKey", "ctrlKey"].map(function (m) { var o = { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }; o[m] = true; var e = new KeyboardEvent("keydown", o); (document.activeElement || document.body).dispatchEvent(e); return [m, e.defaultPrevented]; })`) as Promise<[string, boolean][]>;
/** Tab until the focused element satisfies the page expression (a bounded number of presses) */
const tabTo = async (cond: string, max = 80) => {
  for (let i = 0; i < max; i++) { await press("Tab", "Tab", 9); if (await js(`(function(){var e=document.activeElement;return !!(${cond})})()`)) return true; }
  return false;
};
/** the window at this size, once the page has seen it: the browser sends resize at its next frame, before that frame's animation callbacks */
const viewport = async (width: number, height = 900) => {
  await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await js(`new Promise(function (ok) { requestAnimationFrame(function () { ok(true); }); })`);
};
// What the rows read of the page: its DOM. The header line "rev N · ..." is the revision it shows, the zoom slider the scale, the playhead's left edge the time,
// the breadcrumb "timeline" alone means no compound is opened. A clip is found by its data-id (ids are free text, so no CSS selector is built from one).
const shownRev = `+$("rev").textContent.split(" ")[1]`;
const atRev = (n: number) => `$("rev").textContent.indexOf("rev ${n} ") === 0`;
const node = (id: string) => `[].filter.call(document.querySelectorAll(".clip"), function (n) { return n.dataset.id === ${JSON.stringify(id)}; })[0]`;
const atTop = `$("crumbs").textContent === "timeline"`;
const zoomPps = `+$("zoom").getAttribute("aria-valuenow")`; // the pixels per second, except right after a Ctrl+wheel (the slider rounds to whole numbers)
// (the browser keeps style.left to about 1e-3 px, so this time is exact to about 1e-5 s: rows that compare it use a tolerance well under one frame)
const nowT = () => js(`(parseFloat($("ph").style.left) - parseFloat(getComputedStyle($("ruler")).marginLeft)) / ${zoomPps}`) as Promise<number>;
/** a real click on the ruler at this time: the page seeks there */
const seekTo = async (sec: number) => {
  const rb = await js(`(function(){var r=$("ruler").getBoundingClientRect();return {x:r.left,y:r.top+r.height/2,pps:${zoomPps}}})()`);
  for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x: rb.x + sec * rb.pps, y: rb.y, button: "left", clickCount: 1 });
};
/** a real click on the clip with this id (scrolled to the middle first: many lanes can push it out of the timeline's box, and a lane left at the lower edge
 *  lies under the horizontal scrollbar, which headless Chrome draws over the content, invisibly, and still hit-tests) */
const clickClip = async (id: string) => {
  await still(node(id));
  const b = await js(`(function(){var n=${node(id)}; n.scrollIntoView({block:"center",inline:"nearest"}); var r=n.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  await page("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", clickCount: 1 });
  await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: 1 });
};
/** open the list of a Selector (its combobox: a page expression) and pick the option with this text */
const pick = async (combo: string, label: string) => {
  // a list another one has just closed reads as open until the browser delivers its toggle event, and a click then closes it
  if (!(await untilPage(`the list closed before picking ${label}`, `(${combo}).getAttribute("aria-expanded") !== "true"`))) return false;
  await js(`(${combo}).click()`);
  const opt = `[].filter.call(document.querySelectorAll('[role="option"]'), function (o) { return o.getClientRects().length && o.textContent.trim() === ${JSON.stringify(label)}; })[0]`;
  if (!(await untilPage(`option ${label}`, `!!${opt}`))) {
    console.log("    lists", await js(`JSON.stringify({ expanded: (${combo}).getAttribute("aria-expanded"), open: [].map.call(document.querySelectorAll(":popover-open"), function (p) { return p.textContent.slice(0, 60); }) })`));
    return false;
  }
  await js(`${opt}.click()`);
  return true;
};
/** type a value into a text or number field (a page expression) and leave it: the field commits on blur */
const typeIn = (field: string, v: string) => js(`(function(){var i=${field}; i.focus(); __set(i, ${JSON.stringify(v)}); i.blur();})()`);
/** the zoom slider to this many px per second (a multiple of 10): End is its maximum, 400, and each PageDown takes 10 off */
const zoomTo = async (pps: number) => {
  await js(`$("zoom").focus()`);
  await press("End", "End", 35);
  for (let i = 400; i > pps; i -= 10) await press("PageDown", "PageDown", 34);
};
/** the dialog as drawn hides nothing: what is past its height is in a box that scrolls, and the buttons at its foot are in view */
const uncut = (id: string) => `(function(){var d=document.getElementById("${id}"),b=d.firstElementChild,r=d.getBoundingClientRect();return b.scrollHeight<=b.clientHeight+1&&r.bottom<=innerHeight+1&&[].every.call(d.querySelectorAll(".dactions button"),function(n){var q=n.getBoundingClientRect();return q.top>=r.top-1&&q.bottom<=r.bottom+1})})()`;
const dialogShort = async (id: string) => {
  const bad: number[] = [];
  for (const h of [600, 420]) { await viewport(1440, h); if (!(await untilPage(id + " uncut at " + h, uncut(id), 5_000))) bad.push(h); }
  check(`  the #${id} dialog cuts nothing off in a window 600 px or 420 px high`, !bad.length, bad);
  await viewport(1440);
};
const shot = async (name: string) => {
  const { data } = await page("Page.captureScreenshot", { format: "png" });
  const out = join(process.env.AGENTCUT_UI_SHOTS ?? tmp, `${name}.png`);
  writeFileSync(out, Buffer.from(data, "base64"));
  console.log(`    screenshot: ${out}`);
};

/** the viewer's corner handles and the inspector's Pin panel, on a project of its own; the helper that would run OpenCV is a fake */
async function pinRows() {
  const pinDir = join(tmp, "pin-proj"), hold = join(tmp, "pin-hold"), noPkgs = join(tmp, "pin-nopkgs");
  const logo = join(media, "logo.png");
  ff("-f", "lavfi", "-i", "color=c=red:s=400x200", "-frames:v", "1", logo);
  api.create(pinDir, { preset: "youtube" });
  await applyLatest(pinDir, [{ op: "set_settings", fps: 30 }, { op: "add_clip", track: "main", src: join(media, "a.mp4"), id: "v", duration: 2 },
    { op: "add_clip", track: "overlay", src: logo, id: "logo", at: 0, duration: 2, size: [480, 270], fit: "contain", position: "top_right" }]);
  const tlNow = () => JSON.parse(readFileSync(join(pinDir, "project.json"), "utf8")), clip = () => clipIn(tlNow(), "logo"), rev = () => tlNow().revision as number;
  const fake = fakePath(join(tmp, "fake-surface"));
  writeFake(fake, `#!/usr/bin/env node
import { existsSync } from "node:fs";
if (process.argv.at(-1) === "pass") process.exit(existsSync(${JSON.stringify(noPkgs)}) ? 1 : 0);
while (existsSync(${JSON.stringify(hold)})) await new Promise((r) => setTimeout(r, 20));
const job = JSON.parse(process.argv.at(-1)), n = Math.round(job.duration * job.fps);
// the surface slides right by a thousandth of the frame a sample and is covered from sample 45 on
const samples = Array.from({ length: n }, (_, i) => i >= 45 ? { why: "hidden" } : { q: job.quad.map(([u, v]) => [u + 0.001 * (i - job.at), v]) });
process.stdout.write(JSON.stringify({ samples, shot: [null, null] }));
`);
  const uvWas = process.env.AGENTCUT_UV;
  process.env.AGENTCUT_UV = fake;
  const pinUi = await startUi(pinDir, { port: 0 });
  const revShown = () => untilPage("pin rev " + rev(), atRev(rev()));
  const saved = async (r: number) => { const ok = await until(() => rev() === r, 8000); return ok && (await revShown()); };
  const panel = (sel: string) => untilPage(sel, `!!document.querySelector(${JSON.stringify(sel)}) && !__off_el(document.querySelector(${JSON.stringify(sel)}))`);
  /** the handles' centres in page px */
  const handles = () => js(`[].map.call(document.querySelectorAll(".pinh"), function (n) { var r = n.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, label: n.getAttribute("aria-label") }; })`) as Promise<{ x: number; y: number; w: number; h: number; label: string }[]>;
  /** canvas (1920 px wide) px per page px on the picture */
  const scale = () => js(`(function(){var r=$("frame").getBoundingClientRect();return 1920/Math.min(r.width,r.height*16/9)})()`) as Promise<number>;
  const drag = async (i: number, dx: number, dy: number) => {
    const h = (await handles())[i];
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: h.x, y: h.y, button: "left", buttons: 1, clickCount: 1 });
    for (const s of [0.5, 1]) await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: h.x + dx * s, y: h.y + dy * s, button: "left", buttons: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: h.x + dx, y: h.y + dy, button: "left", clickCount: 1 });
  };
  const off = (a: number[][], b: number[][]) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
  try {
    await page("Page.navigate", { url: pinUi.url });
    await untilPage("pin project", atRev(rev()));
    await js(`window.__off_el = function (n) { return n.disabled === true || n.getAttribute("aria-disabled") === "true"; }`);
    await clickClip("logo");
    await seekTo(0.5);
    const r0 = rev(), before = clip(), centre = await api.placedAt(pinDir, "logo", 0.5);
    check("an unpinned picture has no corner handles", (await panel("#pinon")) && (await handles()).length === 0);
    await click("#pinon");
    await saved(r0 + 1);
    const want = [[centre.x - 240, centre.y - 120], [centre.x + 240, centre.y - 120], [centre.x + 240, centre.y + 120], [centre.x - 240, centre.y + 120]];
    check("pinning starts from where the clip is drawn: nothing jumps", !!clip().corners && off(clip().corners, want) < 1 && JSON.stringify(clip().size) === "[480,240]", clip());
    check("  the placement the corners replace goes in the same step, and the page says so", clip().position === undefined && (await untilPage("removed told", `$("msg").textContent.indexOf("position") >= 0`)), await js(`$("msg").textContent`));
    check("  x, y, scale and rotation are not offered on a pinned clip", await js(`["x", "y", "scale", "rotation"].every(function (k) { return !document.querySelector('[data-prop="' + k + '"]'); }) && !!document.querySelector('[data-prop="opacity"]')`));
    await undoLatest(pinDir);
    check("  one undo puts the clip back", JSON.stringify(clip()) === JSON.stringify(before), clip());
    await applyLatest(pinDir, [{ op: "update_clip", id: "logo", set: { corners: want, size: [480, 240], position: null } }]);
    await revShown();

    check("four corner handles, each named and at least 24 px", await untilPage("handles", `document.querySelectorAll(".pinh").length === 4`) && (await handles()).every((h) => h.w >= 24 && h.h >= 24 && /corner/.test(h.label)), await handles());
    let was = clip().corners, r = rev(), k = await scale();
    await drag(1, -60, 30);
    await saved(r + 1);
    const moved = [was[0], [was[1][0] - 60 * k, was[1][1] + 30 * k], was[2], was[3]];
    check("dragging a handle writes that corner once, on release", rev() === r + 1 && off(clip().corners, moved) < 2, [clip().corners, moved, r, rev()]);
    await undoLatest(pinDir);
    await revShown();
    check("  and one undo takes it back", off(clip().corners, was) < 0.01, clip().corners);

    r = rev();
    await js(`document.querySelector('.pinh[data-corner="0"]').focus()`);
    const shift = 8;
    for (let i = 0; i < 3; i++) await page("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: shift });
    await page("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: shift });
    await saved(r + 1);
    await press("ArrowDown", "ArrowDown", 40);
    await saved(r + 2);
    check("arrow keys move the focused corner (Shift: 10 px), one write a key press, and the playhead stays", rev() === r + 2 && off(clip().corners, [[was[0][0] + 30, was[0][1] + 1], was[1], was[2], was[3]]) < 0.01 && Math.abs((await nowT()) - 0.5) < 0.02, [clip().corners[0], was[0], await nowT()]);

    was = clip().corners; r = rev();
    const h0 = await handles();
    await drag(0, h0[2].x - h0[0].x + 40, h0[2].y - h0[0].y + 40);
    check("a shape no picture can have is explained and not saved", (await untilPage("refused", `$("msg").textContent.indexOf(${JSON.stringify(t("pinBad_crossed"))}) >= 0 || $("msg").textContent.indexOf(${JSON.stringify(t("pinBad_mirrored"))}) >= 0`)) && rev() === r, [await js(`$("msg").textContent`), rev(), r]);
    check("  and the handles go back", await untilPage("handles back", `(function(){var r=document.querySelector('.pinh[data-corner="0"]').getBoundingClientRect();return Math.hypot(r.left+r.width/2-${h0[0].x},r.top+r.height/2-${h0[0].y})<1})()`), await handles());

    await applyLatest(pinDir, [{ op: "update_clip", id: "logo", set: { corners: null } }, { op: "set_keyframes", id: "logo", prop: "corners", keyframes: [[0, was], [1.5, was.map(([x, y]: number[]) => [x - 100, y])]] }]);
    await revShown();
    check("a keyed shape: the panel says a change here adds a key", await untilPage("adds", `!!$("pinkeyed") && $("pinkeyed").textContent === ${JSON.stringify(t("pinKeyAdd", "0.50"))}`), await js(`$("pinpanel").textContent`));
    r = rev();
    await drag(2, 0, 40);
    await saved(r + 1);
    check("  dragging adds that key and keeps the others", clip().keyframes.corners.length === 3 && Math.abs(clip().keyframes.corners[1][0] - 0.5) < 0.02 && rev() === r + 1, clip().keyframes);
    check("  and now says it changes it", await untilPage("changes", `$("pinkeyed").textContent === ${JSON.stringify(t("pinKeyChange", "0.50"))}`));

    // following: cancel leaves nothing; then the download question; then the keys of the followed surface
    writeFileSync(hold, "");
    r = rev();
    await click("#pinfollow");
    check("following shows its progress and a Cancel", await untilPage("busy", `!!$("pinbusy") && !!$("pincancel")`), await js(`$("pinpanel").textContent`));
    await click("#pincancel");
    check("  Cancel leaves the clip as it was: nothing saved, no pending request", (await untilPage("cancelled", `!$("pinbusy") && !!$("pinfollow")`)) && rev() === r && !clip().pending, [rev(), r, clip()]);
    rmSync(hold);
    writeFileSync(noPkgs, "");
    await click("#pinfollow");
    check("the first OpenCV download asks first and states its size", await untilPage("consent", `$("consent").open && /opencv.*50 MB/.test($("clist").textContent) && $("cgo").textContent === ${JSON.stringify(t("followConsentGo"))}`), await js(`$("clist") && $("clist").textContent`));
    await click("#cno");
    check("  Cancel downloads and saves nothing", (await untilPage("closed", `!$("consent").open`)) && rev() === r && !clip().pending, [rev(), r]);
    await click("#pinfollow");
    await untilPage("consent again", `$("consent").open`);
    await click("#cgo");
    await saved(r + 1);
    const keys = clip().keyframes?.corners;
    check("Follow writes the surface's movement as one change", rev() === r + 1 && clip().attach_to === "v" && !clip().pending && keys?.length >= 2 && Math.abs(keys.at(-1)[1][0][0] - keys[0][1][0][0]) > 20, [rev(), r, clip()]);
    check("  and shows what was followed and what was not, with why", await untilPage("result", `!!$("pinresult") && $("pinresult").textContent.indexOf("0.00–1.50 s") >= 0 && $("pinresult").textContent.indexOf(${JSON.stringify(t("pinWhy_hidden"))}) >= 0`), await js(`$("pinpanel").textContent`));
    await undoLatest(pinDir);
    await revShown();
    check("  one undo takes the whole follow back", clip().keyframes.corners.length === 3 && !clip().pending && !clip().attach_to, clip());

    r = rev();
    await click("#pinoff");
    await saved(r + 1);
    check("Unpin removes the corners in one step", clip().corners === undefined && !clip().keyframes?.corners && rev() === r + 1 && (await untilPage("no handles", `!document.querySelector(".pinh") && !!$("pinon")`)), clip());

    // a corner off the canvas stays in reach; Vietnamese, wide and narrow
    await applyLatest(pinDir, [{ op: "update_clip", id: "logo", set: { corners: [[-400, -300], [1500, 250], [1450, 800], [420, 760]] } }]);
    await revShown();
    await js(`document.querySelector('#lang [data-value="vi"]').click()`);
    for (const [w, h] of [[1440, 900], [360, 780]]) {
      await viewport(w, h);
      await js(`$("pinpanel").scrollIntoView({block:"nearest"})`);
      const inside = `(function(){var s=$("stage").getBoundingClientRect(),hs=[].slice.call(document.querySelectorAll(".pinh"));return hs.length===4&&hs.every(function(n){var q=n.getBoundingClientRect();return q.left>=s.left-1&&q.right<=s.right+1&&q.top>=s.top-1&&q.bottom<=s.bottom+1})})()`;
      check(`at ${w} px every handle is inside the picture's stage, the corner off the canvas too`, await untilPage("handles inside " + w, inside), await handles());
      // what sticks out of the panel or is clipped in it (the design system's own screen-reader texts are 1 px boxes)
      const cut = await js(`[].filter.call($("pinpanel").querySelectorAll("*"), function (n) { var s = getComputedStyle(n), q = n.getBoundingClientRect(), r = $("pinpanel").getBoundingClientRect(); if (q.width <= 1 || n.closest(".visually-hidden")) return false; return q.right > r.right + 1 || q.left < r.left - 1 || (s.overflowX !== "visible" && n.scrollWidth > n.clientWidth + 1); }).map(function (n) { return n.tagName + "." + n.className + " " + n.textContent.slice(0, 40); })`) as string[];
      check(`  no sideways scroll and no cut text in the Pin panel at ${w} px`, !cut.length && (await js(`document.documentElement.scrollWidth <= innerWidth`)), cut);
      await js(`$("msg").className = ""`); // the message box would cover the picture
      await shot(`pin-vi-${w}`);
    }
    // at 360 px the viewer and the inspector share a row that scrolls sideways: scrolled to the picture, every handle can be pressed
    await viewport(360, 780);
    await js(`$("stage").scrollIntoView({ inline: "start", block: "nearest" })`);
    const pressable = `[].map.call(document.querySelectorAll(".pinh"), function (n) { var q = n.getBoundingClientRect(); return document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2) === n; })`;
    check("  and scrolled to the picture at 360 px, all four handles take the pointer", await untilPage("pressable", `(function(){var h=${pressable};return h.length===4&&h.every(Boolean)})()`), [await js(pressable), await handles()]);
    await shot("pin-vi-360-viewer");
    await viewport(1440);
    await js(`document.querySelector('#lang [data-value="en"]').click()`);
  } finally {
    await page("Page.navigate", { url: ui.url });
    await untilPage("back on the main project", atRev(load().revision));
    process.env.AGENTCUT_UV = uvWas;
    pinUi.server.closeAllConnections?.();
    await new Promise((ok) => pinUi.server.close(ok));
  }
}

try {
  const wsUrl = await new Promise<string>((ok, fail) => {
    let err = "";
    const to = setTimeout(() => fail(new Error(`Chrome did not start: ${err}`)), 20_000);
    chrome.once("error", (e) => { clearTimeout(to); fail(e); });
    chrome.stderr!.on("data", (c) => { err += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) { clearTimeout(to); ok(m[1]); } });
  });
  ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => { ws!.onopen = ok; ws!.onerror = fail; });
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id)!; pending.delete(msg.id); msg.error ? p.fail(new Error(JSON.stringify(msg.error))) : p.ok(msg.result); }
    else if (msg.method === "Runtime.exceptionThrown") consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text);
    else if (msg.method === "Network.requestWillBeSent") netUrl.set(msg.params.requestId, msg.params.request.url);
    else if (msg.method === "Network.loadingFailed") netError.set(netUrl.get(msg.params.requestId) ?? "", msg.params.errorText);
  };
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  sessionId = (await cdp("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  await page("Runtime.enable");
  await page("Page.enable");
  // Test-side hooks, installed before the page's own script runs, so the product carries none. The page keeps its state private; rows use a short `$`,
  // the page's EventSource (to stop it following the project, or to watch its job events), and a play() that is cut short the moment it starts.
  await page("Page.addScriptToEvaluateOnNewDocument", { source: `(function () {
    window.$ = function (id) { return document.getElementById(id); };
    // the design system's buttons stay focusable when disabled (aria-disabled); its inputs are React-controlled, so a value is typed through the native setter and an input event
    window.__off = function (id) { var n = document.getElementById(id); return !!n && (n.disabled === true || n.getAttribute("aria-disabled") === "true"); };
    window.__set = function (el, v) { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
    var ES = window.EventSource; window.__es = [];
    window.EventSource = function (u, o) { var e = new ES(u, o); window.__es.push(e); window.__trace = window.__trace || []; ["open","error","state","job","proposal","chatmode","chat"].forEach(function (n) { e.addEventListener(n, function (m) { var x = ""; try { var d = JSON.parse(m.data); x = n === "state" ? d.revision : n === "job" ? d.kind + ":" + d.status : n === "proposal" ? "seq" + d.seq + ":" + (d.proposal ? d.proposal.id : "null") : n === "chatmode" ? "busy=" + d.busy + " seq" + d.seq : n === "chat" ? d.kind : ""; } catch (_) {} window.__trace.push([Math.round(performance.now()), "sse-" + n, x]); }); });
      // while window.__heldStates is a list, the page's state events wait in it (calls to make later)
      var add = e.addEventListener; e.addEventListener = function (n, f) { return add.call(e, n, n !== "state" ? f : function (m) { if (window.__heldStates) window.__heldStates.push(function () { f(m); }); else f(m); }); };
      return e; };
    (function () { var f0 = window.fetch; window.__trace = window.__trace || []; window.__frameInflight = 0; window.__frameDone = [];
      window.fetch = function (u) { var s = String(u), k = s.indexOf("/api/"), lab = k >= 0 ? s.slice(k, k + 90) : "", t0 = Math.round(performance.now()), isFrame = lab.indexOf("/api/frame") === 0, r = f0.apply(this, arguments);
        if (lab.indexOf("/api/state") === 0 || lab.indexOf("/api/jobs") === 0 || lab.indexOf("/api/chat") === 0 || lab.indexOf("/api/render") === 0 || lab.indexOf("/api/ops") === 0 || isFrame) { window.__trace.push([t0, "fetch", lab]); if (isFrame) window.__frameInflight++;
          r.then(function (x) { window.__trace.push([Math.round(performance.now()), "done", x.status + " " + lab.slice(0, 40)]); }, function () { window.__trace.push([Math.round(performance.now()), "abort", lab.slice(0, 40)]); });
          if (isFrame) { var t = +new URL(s, location.href).searchParams.get("t"); var end = function (ok) { window.__frameInflight--; if (ok) window.__frameDone.push(t); }; r.then(function (x) { end(x.ok); }, function () { end(false); }); } }
        return r; }; })();
    var play = HTMLMediaElement.prototype.play; window.__cutPlays = 0;
    HTMLMediaElement.prototype.play = function () { var p = play.apply(this, arguments); if (window.__pauseAfterPlay) { window.__cutPlays++; this.pause(); } return p; };
    // a browser with no HEVC decoder (Chrome on a host without one) until a row says otherwise; every question about hvc1 is counted
    var canPlay = HTMLMediaElement.prototype.canPlayType; window.__hvcAsked = 0; window.__hvcOk = false;
    HTMLMediaElement.prototype.canPlayType = function (type) { if (/hvc1/.test(type)) { window.__hvcAsked++; return window.__hvcOk ? "probably" : ""; } return canPlay.apply(this, arguments); };
  })()` });
  await page("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  console.log("page");
  await page("Page.navigate", { url: ui.url });
  check("timeline renders every top-level clip", await untilPage("clips", `document.querySelectorAll("#lanes .clip").length === 3`),
    await js(`document.querySelectorAll("#lanes .clip").length`).catch(() => null));
  const tks = load().tracks as any[];
  check("lanes follow the tracks as CapCut lays them out: picture tracks above, the top layer first, the audio tracks below", JSON.stringify(await js(`[].map.call(document.querySelectorAll(".lane"), function (l) { return l.dataset.track; })`)) ===
    JSON.stringify(tks.filter((t) => t.kind !== "audio").reverse().concat(tks.filter((t) => t.kind === "audio")).map((t) => t.id)));
  const stripTiles = `${node("vid1")}.querySelectorAll(".clip-thumbs img")`;
  await untilPage("thumbnail strip", `${stripTiles}.length > 0`);
  const stripTimes = await js(`Array.from(${stripTiles}, tile => new URL(tile.src).searchParams.get("t")).map(t => "?t=" + t).join()`);
  check("a video clip shows a thumbnail strip: one frame per tile, at the source time each tile plays", stripTimes === "?t=0.50,?t=1.50,?t=2.00", stripTimes);
  const tiles = await js(`(function(){var c=${node("vid1")}, s=c.querySelector(".clip-thumbs"), b=c.getBoundingClientRect(), l=c.querySelector(".clabel").getBoundingClientRect(), im=[].map.call(s.querySelectorAll("img"), function (i) { return i.getBoundingClientRect(); });
    var top=document.elementFromPoint(l.left+3, l.top+l.height/2), hit=document.elementFromPoint(im[1].left+im[1].width/2, im[1].bottom-4);
    return {hidden:s.getAttribute("aria-hidden"), lefts:im.map(function (r) { return Math.round(r.left - b.left - c.clientLeft); }), tops:im.map(function (r) { return Math.round(r.top - b.top - c.clientTop); }), heights:im.map(function (r) { return Math.round(r.height); }), inner:c.clientHeight,
      label:!!top && !!top.closest(".clabel") && l.bottom <= b.bottom, hit:hit === c};})()`);
  check("  its tiles fill the clip from its left edge, side by side 68 px apart and as tall as the clip, under the clip's label; a press on a tile is a press on the clip; hidden from assistive tech",
    tiles.hidden === "true" && tiles.lefts.join() === "0,68,136" && tiles.tops.every((y: number) => y === 0) && tiles.heights.every((h: number) => h === tiles.inner) && tiles.label && tiles.hit, tiles);
  check("viewer shows a rendered frame", await untilPage("frame", `$("frame").src.indexOf("blob:") === 0 && $("frame").naturalWidth > 0`));
  const lang = (l: string) => js(`$("lang").querySelector('[data-value="${l}"]').click()`);
  const langNow = `$("lang").querySelector('[aria-checked="true"]').dataset.value`;
  await lang("vi");
  check("the language switch shows the page in Vietnamese", await untilPage("vi", `$("play").textContent === "Phát" && $("selinfo").textContent === "Chọn một clip trên timeline." && document.documentElement.lang === "vi"`), await js(`[$("play").textContent, $("selinfo").textContent]`));
  await reload();
  check("  the choice outlives a reload", await untilPage("vi reloaded", `${atRev(load().revision)} && $("play").textContent === "Phát" && ${langNow} === "vi"`), await js(`[$("play").textContent, ${langNow}]`));
  await lang("en");
  check("  and switching back shows English again", await untilPage("en", `$("play").textContent === "Play" && $("rev").textContent.indexOf("rev ") === 0`), await js(`$("play").textContent`));

  console.log("inspector");
  await click(`[data-id="txt1"]`);
  await untilPage("inspector tabs", `!!$("itab-more")`);
  await click("#itab-more"); // every field, the JSON and the keyframe list: the tab the rows below use
  check("click selects the clip", await untilPage("selection", `$("selinfo").textContent.indexOf("txt1") === 0 && $("insp").value.indexOf('"Hello"') > 0`));
  await js(`(function(){var c=JSON.parse($("insp").value); c.text="Edited in Chrome"; c.color="#ffcc00"; $("insp").value=JSON.stringify(c,null,2); $("applyc").click();})()`);
  check("inspector edit lands in project.json", await untilFile((tl) => clipIn(tl, "txt1")?.text === "Edited in Chrome" && clipIn(tl, "txt1")?.color === "#ffcc00"), clipIn(load(), "txt1"));
  check("page picks up the new revision", await untilPage("revision", `${atRev(load().revision)} && document.querySelector('[data-id="txt1"]').textContent.indexOf("Edited") > 0`));
  await applyLatest(dir, [{ op: "update_clip", id: "vid1", set: { color: { exposure: 0.2, contrast: 0.1 } } }]);
  await click(`[data-id="vid1"]`);
  check("click selects the graded clip", await untilPage("selection2", `$("selinfo").textContent.indexOf("vid1") === 0 && $("insp").value.indexOf('"contrast"') > 0`));
  await js(`(function(){var c=JSON.parse($("insp").value); delete c.color.contrast; $("insp").value=JSON.stringify(c,null,2); $("applyc").click();})()`);
  check("a key deleted inside a nested field is removed from project.json", await untilFile((tl) => { const g = clipIn(tl, "vid1")?.color; return g?.exposure === 0.2 && !("contrast" in g); }), clipIn(load(), "vid1")?.color);
  await click(`[data-id="txt1"]`);
  check("txt1 selected again", await untilPage("reselect", `$("selinfo").textContent.indexOf("txt1") === 0 && $("kfadd") && !__off("kfadd") && ${atRev(load().revision)}`), await js(`$("selinfo").textContent`));
  // Placement (Basic tab): a suggestion names the move and why, with a before|after picture; Apply is one undoable edit at the revision it measured
  await applyLatest(dir, [{ op: "update_clip", id: "txt1", set: { y: "2%" } }]);
  const revL = load().revision;
  await untilPage("at revL", atRev(revL));
  await click("#itab-basic");
  await untilPage("placement", `!!$("placesuggest")`);
  await click("#placesuggest");
  check("Placement: Suggest shows the move, its reason and the before|after picture", await untilPage("suggested",
    `!!document.querySelector('#placement .placerow[data-status="move"]') && $("placement").textContent.indexOf("title-safe") > 0 && !!$("placepic") && $("placepic").complete && $("placepic").naturalWidth > 0`, 20000),
    await js(`$("placement") && $("placement").textContent`));
  await click("#placeapply");
  check("  Apply writes the suggested y as one revision", await untilFile((tl) => tl.revision === revL + 1 && /^\d+(\.\d+)?%$/.test(clipIn(tl, "txt1")?.y) && clipIn(tl, "txt1")?.y !== "2%"), clipIn(load(), "txt1"));
  await undoLatest(dir, 2);
  await untilPage("placement undone", atRev(load().revision));
  await click("#itab-more");
  await untilPage("more tab", `!!$("insp")`);

  console.log("viewer at the end of the timeline");
  await js(`$("vstat").textContent = ""`);
  await seekTo(parseFloat(await js(`$("dur").textContent`)) + 0.5); // a click past the end seeks to the end
  check("the playhead at the duration shows the last frame, not an out-of-timeline error", await untilPage("end frame", `$("vstat").textContent.indexOf("ms/frame") > 0`), await js(`$("vstat").textContent`));

  // A drag on the ruler shows pictures while the pointer is still down, however fast the moves come: one light request at a time, never cancelled
  // by the next move, and the next asks for the newest time. The release shows the exact picture of where it ended. The DevTools Fetch domain holds
  // this page's /api/frame requests, so the order of the answers is the row's, not the machine's.
  console.log("viewer, scrubbing");
  {
    const held: { id: string; t: number; scale: number; rev: number; lightFlag: boolean }[] = [];
    const listen = (m: MessageEvent) => {
      const msg = JSON.parse(String(m.data));
      if (msg.sessionId !== sessionId || msg.method !== "Fetch.requestPaused") return;
      const u = new URL(msg.params.request.url);
      held.push({ id: msg.params.requestId, t: Number(u.searchParams.get("t")), scale: Number(u.searchParams.get("scale")), rev: Number(u.searchParams.get("rev")), lightFlag: u.searchParams.get("light") === "1" });
    };
    // the exact picture is at the viewer's scale (frameScale, the square project in the stage box); a drag's is below it
    const full = await js(`(function(){var b=$("stage").getBoundingClientRect();return Math.max(0.25,Math.min(1,Math.ceil(4*Math.min(b.width/1080,b.height/1080)*devicePixelRatio)/4))})()`) as number;
    const light = (r: { scale: number }) => r.scale < full;
    const go = async (r: { id: string }) => { await page("Fetch.continueRequest", { requestId: r.id }).catch(() => {}); };
    const rb = await js(`(function(){var r=$("ruler").getBoundingClientRect();return {x:r.left,y:r.top+r.height/2,pps:${zoomPps}}})()`);
    const X = (s: number) => rb.x + s * rb.pps, total = parseFloat(await js(`$("dur").textContent`)), fps = load().settings.fps;
    // the pointer keeps moving, every 25 ms (under the 32 ms pause the page once waited for), until stopped: a drag that is never still. The page's own
    // timer makes the moves: sent from this process, a stall here of STILL_MS was a rest, which rightly asks for the exact picture mid-drag. A stall of
    // the page delays the next move along with the viewer's STILL_MS timer, and the move, due first, runs first. Press and release are real input.
    const drag = (from: number, to: number) => js(`(function () { var ruler = $("ruler"), i = 0; window.__sent = 0;
      window.__drag = setInterval(function () {
        i++; var s = i <= 20 ? ${from} + ${to - from} * i / 20 : ${to} + (i % 2 ? ${1 / rb.pps} : 0);
        ruler.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: ${rb.x} + s * ${rb.pps}, clientY: ${rb.y} }));
        window.__sent = i;
      }, 25); })()`);
    const sent = () => js("window.__sent") as Promise<number>;
    const stop = () => js("clearInterval(window.__drag)");
    const press = (s: number, type: "mousePressed" | "mouseReleased") => page("Input.dispatchMouseEvent", { type, x: X(s), y: rb.y, button: "left", clickCount: 1 });
    const shownWidth = () => js(`$("frame").naturalWidth`) as Promise<number>;
    ws!.addEventListener("message", listen);
    try {
      await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/frame*" }] });
      // the moves as the page received them: a pause of STILL_MS (150 ms) is a rest, which rightly asks for the exact picture mid-drag, so a failure below names the longest one
      await js(`window.__mv = []; document.addEventListener("mousemove", window.__mvf = function () { window.__mv.push(performance.now()); }, true); true`);
      const restGap = () => js(`window.__mv.slice(1).reduce(function (m, x, i) { return Math.max(m, x - window.__mv[i]); }, 0)`) as Promise<number>;
      await press(0.5, "mousePressed");
      await drag(0.5, 1.5);
      const first = await until(() => held.some(light), 8000, 20);
      await sleep(600); // the drag goes on; the held request is still unanswered
      await until(async () => (await sent()) > 22, 8000, 20); // and has reached its end (a loaded machine sends the moves late)
      const asked = held.slice();
      check("a drag asks for a light picture while the pointer moves, and only one while that one is unanswered (not one per move)",
        first && asked.length === 1 && light(asked[0]), { asked, restGapMs: Math.round(await restGap()), sent: await sent() });
      if (asked[0]) await go(asked[0]);
      const next = await until(() => held.length > 1, 8000, 20);
      const lightShown = await untilPage("light picture", `$("frame").naturalWidth > 0 && $("frame").naturalWidth < ${1080 * full}`);
      check("  its answer is shown during the drag, and the next request asks for the newest time, not the one the first was asked for",
        next && lightShown && light(held[1]) && Math.abs(held[1].t - 1.5) < 0.02, { held, width: await shownWidth() });
      await sleep(400);
      check("  the request it waits on is not cancelled by the moves after it: still one more asked", held.length === 2, { held, longestGapMs: Math.round(await restGap()) });
      await stop();
      await js(`document.removeEventListener("mousemove", window.__mvf, true); true`);
      const beforeRelease = held.length;
      await press(2.5, "mouseReleased");
      const exact = await until(() => held.some((r, i) => i >= beforeRelease && !light(r)), 8000, 20), fin = held.find((r, i) => i >= beforeRelease && !light(r));
      const tNow = await nowT();
      check("the release asks for the full picture of exactly where the playhead stopped", exact && !!fin && Math.abs(fin.t - tNow) < 1e-3 && Math.abs(tNow - 2.5) < 0.02, { fin, tNow });
      check("  the drag's requests say they are light (an interactive picture); the release's does not", !!fin && !fin.lightFlag && beforeRelease > 0 && held.slice(0, beforeRelease).every((r) => r.lightFlag), held);
      if (fin) await go(fin);
      const sharp = await untilPage("full picture", `$("frame").naturalWidth === ${1080 * full}`);
      for (const r of held.slice(1)) if (r !== fin) await go(r); // the light reply still on its way is answered last
      await sleep(500);
      check("  and a light reply answered after it does not replace it", sharp && (await shownWidth()) === 1080 * full, { width: await shownWidth(), held });

      // a new revision while a light request is on its way: the release asks for the new revision's full picture; a reply of the old one never replaces it
      held.length = 0;
      await press(2.5, "mousePressed");
      await drag(2.5, 1);
      await until(() => held.some(light), 8000, 20);
      const rev0 = load().revision;
      await applyLatest(dir, [{ op: "add_marker", t: 4.5, label: "scrub" }]);
      await untilPage("revision during the drag", atRev(rev0 + 1));
      await stop();
      await press(1, "mouseReleased");
      // (the new revision asks for its own exact picture when it lands; the release's is the one at 1 s)
      const atRelease = (r: { t: number; scale: number; rev: number }) => r.rev > rev0 && !light(r) && Math.abs(r.t - 1) < 0.02;
      const asked2 = await until(() => held.some(atRelease), 8000, 20), fin2 = held.find(atRelease);
      if (fin2) await go(fin2);
      await untilPage("new revision's picture", `$("frame").naturalWidth === ${1080 * full}`);
      for (const r of held) if (r !== fin2) await go(r);
      await sleep(500);
      check("a revision that lands during a drag gets its own full picture at the release; the reply asked at the old revision does not replace it",
        asked2 && (await shownWidth()) === 1080 * full, { held, width: await shownWidth() });

      // a drag past the end: the release asks for the last frame, which the server answers
      held.length = 0;
      await press(total - 1, "mousePressed");
      await drag(total - 1, total + 1);
      await until(() => held.some(light), 8000, 20);
      await stop();
      await js(`$("vstat").textContent = ""`);
      await press(total + 1, "mouseReleased");
      await until(() => held.some((r) => !light(r)), 8000, 20);
      await page("Fetch.disable");
      for (const r of held) await go(r);
      const end = held.find((r) => !light(r));
      check("a drag past the end asks for the last frame, and it is shown", !!end && Math.abs(end.t - (total - 1 / fps)) < 1e-3
        && await untilPage("end picture", `$("vstat").textContent.indexOf("ms/frame") > 0 && $("frame").naturalWidth === ${1080 * full}`), { end, vstat: await js(`$("vstat").textContent`) });
    } finally {
      await stop().catch(() => {});
      await page("Fetch.disable").catch(() => {});
      for (const r of held) await go(r);
      ws!.removeEventListener("message", listen);
    }
    await applyLatest(dir, [{ op: "clear_markers", match: "scrub" }]); // the rows below count the markers
    await untilPage("marker removed", atRev(load().revision));
  }

  console.log("keyframes");
  await seekTo(1);
  await pick(`$("kfprop")`, "opacity");
  await click("#kfadd");
  check("+ key at playhead -> set_keyframes", await untilFile((tl) => JSON.stringify(clipIn(tl, "txt1")?.keyframes?.opacity) === "[[0.8,1]]"), clipIn(load(), "txt1").keyframes);
  await untilPage("kf row", `document.querySelectorAll("#kfbox .kfrow").length === 1`);
  await seekTo(0.2);
  await click("#kfadd");
  await untilFile((tl) => clipIn(tl, "txt1")?.keyframes?.opacity?.length === 2);
  await untilPage("kf rows", `document.querySelectorAll("#kfbox .kfrow").length === 2`);
  await typeIn(`document.querySelectorAll("#kfbox .kfrow")[0].querySelector('[data-col="v"]')`, "0");
  await untilFile((tl) => clipIn(tl, "txt1")?.keyframes?.opacity?.[0]?.[1] === 0);
  await untilPage("rerender", `${atRev(load().revision)} && document.querySelectorAll("#kfbox .kfrow")[0].querySelector('[data-col="v"]').value === "0"`);
  await pick(`document.querySelectorAll("#kfbox .kfrow")[1].querySelector('[data-col="ease"]')`, "ease_out");
  check("edit value + pick easing", await untilFile((tl) => JSON.stringify(clipIn(tl, "txt1")?.keyframes?.opacity) === `[[0,0],[0.8,1,"ease_out"]]`), clipIn(load(), "txt1").keyframes);
  {
    const before = JSON.stringify(clipIn(load(), "txt1").keyframes), f = `document.querySelectorAll("#kfbox .kfrow")[0].querySelector('[data-col="v"]')`;
    await js(`${f}.focus()`);
    const b = await js(`(function(){var r=${f}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await page("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.x, y: b.y, deltaX: 0, deltaY: 100 });
    await sleep(400);
    check("  the wheel over a focused keyframe value does not change it", JSON.stringify(clipIn(load(), "txt1").keyframes) === before, clipIn(load(), "txt1").keyframes);
    await js(`document.activeElement.blur()`);
  }
  check("keyframe ticks on the timeline clip", await untilPage("ticks", `${atRev(load().revision)} && document.querySelectorAll('[data-id="txt1"] .kf').length === 2`));
  // drag the 0.8 s tick right by 0.4 s (pps 80 -> 32 px)
  const kb = await js(`(function(){var k=document.querySelectorAll('[data-id="txt1"] .kf')[1].getBoundingClientRect();return {x:k.left+k.width/2,y:k.top+k.height/2}})()`);
  await page("Input.dispatchMouseEvent", { type: "mousePressed", x: kb.x, y: kb.y, button: "left", clickCount: 1 });
  await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: kb.x + 16, y: kb.y, button: "left" });
  await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: kb.x + 32, y: kb.y, button: "left" });
  await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: kb.x + 32, y: kb.y, button: "left", clickCount: 1 });
  check("drag a tick moves the keyframe", await untilFile((tl) => Math.abs(clipIn(tl, "txt1")?.keyframes?.opacity?.[1]?.[0] - 1.2) < 0.02), clipIn(load(), "txt1").keyframes);
  await untilPage("rerender", `document.querySelectorAll("#kfbox .kfrow").length === 2 && ${atRev(load().revision)}`);
  await js(`document.querySelectorAll("#kfbox .kfrow")[0].querySelector('[data-col="del"]').click()`);
  check("delete a keyframe", await untilFile((tl) => clipIn(tl, "txt1")?.keyframes?.opacity?.length === 1), clipIn(load(), "txt1").keyframes);
  await shot("keyframes");

  console.log("custom easing curve");
  {
    const before = clipIn(load(), "txt1").keyframes.opacity;
    await applyLatest(dir, [{ op: "set_keyframes", id: "txt1", prop: "opacity", keyframes: [[0, 0], [0.8, 1]] }]);
    await untilPage("two rows", `document.querySelectorAll("#kfbox .kfrow").length === 2 && ${atRev(load().revision)}`);
    const ease = () => clipIn(load(), "txt1")?.keyframes?.opacity?.[1]?.[2], is = (w: number[]) => untilFile((tl) => JSON.stringify(clipIn(tl, "txt1")?.keyframes?.opacity?.[1]?.[2]) === JSON.stringify(w));
    const shown = (w: number[]) => untilPage("curve shown", `${atRev(load().revision)} && [].map.call(document.querySelectorAll("#kfbox [data-curve]"), function (i) { return Number(i.value); }).join() === "${w.join()}"`);
    const num = (n: string) => `document.querySelector('#kfbox [data-curve="${n}"]')`;
    await pick(`document.querySelectorAll('#kfbox [data-col="ease"]')[1]`, t("easeCustom"));
    check("picking custom curve writes a Bezier and shows the editor", await is([0.25, 0.1, 0.25, 1]) && await shown([0.25, 0.1, 0.25, 1]), ease());
    let rev = load().revision;
    await typeIn(num("x1"), "0.16");
    check("typing a number writes the curve, one revision", await is([0.16, 0.1, 0.25, 1]) && load().revision === rev + 1 && await shown([0.16, 0.1, 0.25, 1]), [ease(), load().revision - rev]);
    rev = load().revision;
    const handle = `document.querySelector('#kfbox [data-handle="1"]')`;
    await js(`${handle}.scrollIntoView({ block: "center" })`);
    await js(`${handle}.focus()`);
    await press("ArrowUp", "ArrowUp", 38);
    check("an arrow key moves the handle by 0.01, one revision, and the handle keeps the focus", await is([0.16, 0.11, 0.25, 1]) && await shown([0.16, 0.11, 0.25, 1]) && load().revision === rev + 1
      && await js(`document.activeElement === ${handle}`), [ease(), load().revision - rev]);
    rev = load().revision;
    // the handle dragged to progress (0.5, 1.5): the drawing is 224 x 204 units, its progress square 200 x 60 per unit from (12, 12)
    const from = await js(`(function(){var r=${handle}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    const to = await js(`(function(){var r=document.querySelector("#kfbox .curve svg").getBoundingClientRect();return {x:r.left+r.width*(12+0.5*200)/224,y:r.top+r.height*(12+(2-1.5)*60)/204}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: (from.x + to.x) / 2, y: (from.y + to.y) / 2, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: to.x, y: to.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1 });
    const near = (e: any) => Array.isArray(e) && Math.abs(e[0] - 0.5) <= 0.01 && Math.abs(e[1] - 1.5) <= 0.02 && e[2] === 0.25 && e[3] === 1;
    // 1.5 overshoots opacity, which stops at 1: refused, and the editor goes back to the saved curve
    check("a drag to a curve that would pass opacity 1 is refused: nothing saved, the saved curve shown again", await untilPage("refused", `$("msg").className === "err"`) && load().revision === rev && await shown([0.16, 0.11, 0.25, 1]), [ease(), await js(`$("msg").textContent`)]);
    await applyLatest(dir, [{ op: "set_keyframes", id: "txt1", prop: "x", keyframes: [[0, 200, [0.16, 0.11, 0.25, 1]], [1, 800, [0.16, 0.11, 0.25, 1]]] }]);
    await untilPage("x rows", `document.querySelectorAll("#kfbox .curve").length === 3 && ${atRev(load().revision)}`);
    const xs = `[].filter.call(document.querySelectorAll("#kfbox .kfprop"), function (p) { return p.textContent.indexOf("x") === 0; })[0]`;
    rev = load().revision;
    const svg = `${xs}.querySelectorAll(".curve svg")[1]`;
    await js(`${svg}.scrollIntoView({ block: "center" })`);
    const a = await js(`(function(){var r=${svg}.querySelector('[data-handle="1"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    const b = await js(`(function(){var r=${svg}.getBoundingClientRect();return {x:r.left+r.width*(12+0.5*200)/224,y:r.top+r.height*(12+(2-1.5)*60)/204}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.x, y: b.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: 1 });
    const second = () => clipIn(load(), "txt1")?.keyframes?.x?.[1]?.[2];
    check("dragging a handle writes the curve once, on release", await untilFile((tl) => near(clipIn(tl, "txt1")?.keyframes?.x?.[1]?.[2])) && load().revision === rev + 1, [second(), load().revision - rev]);
    await untilPage("drag shown", atRev(load().revision));
    await undoLatest(dir);
    check("one undo takes the drag back, and the editor follows", JSON.stringify(second()) === JSON.stringify([0.16, 0.11, 0.25, 1])
      && await untilPage("undone", `${atRev(load().revision)} && ${xs}.querySelectorAll('[data-curve="y1"]')[1].value === "0.11"`), second());
    for (const l of ["en", "vi"] as const) for (const [w, h] of [[1440, 900], [360, 768]]) {
      await lang(l); await viewport(w, h);
      await js(`${xs}.querySelector(".curve").scrollIntoView({ block: "center", inline: "end" })`);
      check(`  the curve editor fits the inspector (${l}, ${w} px)`, await untilPage(`fits ${l} ${w}`, `(function(){ var c = ${xs}.querySelector(".curve"), b = c.getBoundingClientRect(), s = $("sidebody").getBoundingClientRect(), svg = c.querySelector("svg").getBoundingClientRect();
        return c.scrollWidth <= c.clientWidth + 1 && b.left >= s.left - 1 && b.right <= s.right + 1 && svg.width >= 180 && [].every.call(c.querySelectorAll("input"), function (i) { return i.getBoundingClientRect().width >= 40; }); })()`));
      await shot(`curve-${l}-${w}`);
      await js(`$("main").scrollLeft = 0`);
    }
    await lang("en"); await viewport(1440);
    await applyLatest(dir, [{ op: "set_keyframes", id: "txt1", prop: "x", keyframes: null }, { op: "set_keyframes", id: "txt1", prop: "opacity", keyframes: before }]);
    await untilPage("restored", `document.querySelectorAll("#kfbox .kfrow").length === 1 && ${atRev(load().revision)}`);
  }

  console.log("timeline gestures");
  // two clips on a scratch track "g", removed with the track at the end of this section so the counts of the later rows are unchanged
  const tStart = await nowT();
  await applyLatest(dir, [
    { op: "add_clip", track: "g", type: "color", color: "red", id: "gm", at: 0.5, duration: 1 },
    { op: "add_clip", track: "g", type: "color", color: "green", id: "gt", at: 2, duration: 2 },
  ]);
  await untilPage("gesture clips", `!!${node("gm")} && !!${node("gt")} && ${atRev(load().revision)}`);
  /** real mouse drag from the centre of the element, horizontally by dx px, in two moves */
  const dragBy = async (sel: string, dx: number) => {
    const b = await js(`(function(){var r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.x + dx / 2, y: b.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.x + dx, y: b.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x + dx, y: b.y, button: "left", clickCount: 1 });
  };
  const settled = () => untilPage("redrawn", atRev(load().revision));
  // pps is 80 here: 40 px = 0.5 s
  await dragBy(`[data-id="gm"]`, 40);
  check("dragging a clip moves it by the dragged time and keeps its length", await untilFile((tl) => Math.abs(Number(clipIn(tl, "gm")?.start) - 1) < 0.02 && clipIn(tl, "gm")?.duration === 1), clipIn(load(), "gm"));
  await settled();
  {
    // the selected clip's handles are drawn inside its 2 px border: a press on the handle's inner pixel trims too
    await click(`[data-id="gt"]`);
    await settled();
    const ib = await js(`(function(){var n=${node("gt")}, r=n.querySelector(".h.r").getBoundingClientRect();return {x:r.left+0.5,y:r.top+r.height/2,sel:n.classList.contains("sel")}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: ib.x, y: ib.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: ib.x + 20, y: ib.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: ib.x + 40, y: ib.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: ib.x + 40, y: ib.y, button: "left", clickCount: 1 });
    check("a drag from the inner pixel of a selected clip's right handle trims it, not moves it", ib.sel && await untilFile((tl) => Math.abs(clipIn(tl, "gt")?.duration - 2.5) < 0.02 && Math.abs(Number(clipIn(tl, "gt")?.start) - 2) < 0.02), clipIn(load(), "gt"));
    await settled();
    await applyLatest(dir, [{ op: "update_clip", id: "gt", set: { duration: 2 } }]);
    await settled();
  }
  await dragBy(`[data-id="gt"] .h.r`, 40);
  check("dragging a clip's right edge lengthens it and leaves its start", await untilFile((tl) => Math.abs(clipIn(tl, "gt")?.duration - 2.5) < 0.02 && Math.abs(Number(clipIn(tl, "gt")?.start) - 2) < 0.02), clipIn(load(), "gt"));
  await settled();
  await dragBy(`[data-id="gt"] .h.l`, 40);
  check("dragging a clip's left edge cuts its head: later start, shorter by the same time", await untilFile((tl) => Math.abs(Number(clipIn(tl, "gt")?.start) - 2.5) < 0.02 && Math.abs(clipIn(tl, "gt")?.duration - 2) < 0.02), clipIn(load(), "gt"));
  await settled();

  await click(`[data-id="gt"]`);
  await seekTo(3.5);
  await click("#tsplit");
  check("the toolbar's Split cuts the selected clip at the playhead", await untilFile((tl) => { const g = tl.tracks.find((t: any) => t.id === "g").clips; return g.length === 3 && g.some((c: any) => c.id === "gt" && Math.abs(c.duration - 1) < 0.02); }), load().tracks.find((t: any) => t.id === "g").clips);
  await settled();
  await click(`[data-id="gm"]`);
  await click("#itab-more"); // the Apply-ops box below is on the More tab once a clip is selected
  const revView = load().revision, leftOf = (id: string) => js(`parseFloat(${node(id)}.style.left)`) as Promise<number>;
  const gmStart = Number(clipIn(load(), "gm").start); // the clip's left edge is its start times the scale, so the scale after a wheel zoom is read from it
  await zoomTo(200);
  check("the zoom slider rescales the timeline: a clip is drawn at its start times the new scale", await leftOf("gm") === 200 * gmStart, await js(`${node("gm")}.style.left`));
  const sb = await js(`(function(){var r=$("scroll").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  await page("Input.dispatchMouseEvent", { type: "mouseWheel", x: sb.x, y: sb.y, deltaX: 0, deltaY: -100, modifiers: 2 });
  check("Ctrl + wheel up zooms in, and the slider follows", await untilPage("wheel zoom", `(function(){var p = parseFloat(${node("gm")}.style.left) / ${gmStart}; return p > 200 && Math.abs(${zoomPps} - p) < 1})()`), await js(`[${node("gm")}.style.left, $("zoom").value]`));
  {
    // zoomed far out a clip is a few px wide: its middle still moves it, 4 px at 10 px/s = 0.4 s
    await zoomTo(10);
    await settled();
    const s0 = Number(clipIn(load(), "gm").start), d0 = clipIn(load(), "gm").duration;
    check("  zoomed out, the trim handles narrow to a quarter of the clip each", await untilPage("narrow handles", `(function(){var n=${node("gm")}, h=n && n.querySelector(".h.r"); return !!h && parseFloat(h.style.width) === parseFloat(n.style.width) / 4})()`),
      await js(`(function(){var n=${node("gm")}; return n ? n.outerHTML.slice(0, 300) : "no node"})()`));
    await dragBy(`[data-id="gm"]`, 4);
    check("  and a drag of its middle moves it, keeping its length", await untilFile((tl) => Math.abs(Number(clipIn(tl, "gm")?.start) - (s0 + 0.4)) < 0.02 && clipIn(tl, "gm")?.duration === d0), clipIn(load(), "gm"));
    await settled();
    {
      // selected and narrower than its CSS padding, the box is wider than the clip: a press just past the drawn left handle moves it, not trims it
      await click(`[data-id="gm"]`, { dx: 0 });
      await settled();
      const g = await js(`(function(){var n=${node("gm")}, h=n.querySelector(".h.l").getBoundingClientRect(), r=n.getBoundingClientRect();return {x:h.right+1,y:r.top+r.height/2,sel:n.classList.contains("sel"),inside:h.right+1<r.right}})()`);
      const m0 = Number(clipIn(load(), "gm").start), d1 = clipIn(load(), "gm").duration;
      await page("Input.dispatchMouseEvent", { type: "mousePressed", x: g.x, y: g.y, button: "left", clickCount: 1 });
      await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: g.x + 2, y: g.y, button: "left" });
      await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: g.x + 4, y: g.y, button: "left" });
      await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: g.x + 4, y: g.y, button: "left", clickCount: 1 });
      check("  selected, a press just past its drawn left handle moves it (the trim zone is the handle as drawn)", g.sel && g.inside && await untilFile((tl) => Math.abs(Number(clipIn(tl, "gm")?.start) - (m0 + 0.4)) < 0.02 && clipIn(tl, "gm")?.duration === d1), { g, clip: clipIn(load(), "gm") });
      await settled();
    }
    // a real press 1 px inside the clip's right edge (its border included): the trim zone, which the page hit-tests by position
    const eb = await js(`(function(){var r=${node("gm")}.getBoundingClientRect();return {x:r.right-1,y:r.top+r.height/2}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: eb.x, y: eb.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: eb.x + 2, y: eb.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: eb.x + 4, y: eb.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: eb.x + 4, y: eb.y, button: "left", clickCount: 1 });
    check("  and a drag from its last pixel lengthens it, keeping its start", await untilFile((tl) => Math.abs(clipIn(tl, "gm")?.duration - (d0 + 0.4)) < 0.02 && Math.abs(Number(clipIn(tl, "gm")?.start) - (s0 + 0.8)) < 0.02), clipIn(load(), "gm"));
    await settled();
  }
  const revZoom = load().revision, gmNow = Number(clipIn(load(), "gm").start); // the drag above was an edit; the zoom after it is not
  await zoomTo(80);
  check("zooming changes the view only, not the project", await leftOf("gm") === 80 * gmNow && load().revision === revZoom && revView <= revZoom, { rev: load().revision, revZoom });

  // seek: a click on the ruler puts the playhead at the clicked time; the playhead before is elsewhere
  await seekTo(0);
  await seekTo(2.5);
  // the playhead's edge is where the page puts the time; the "x.xx s" text is that time rounded
  check("clicking the ruler seeks the playhead to that time", Math.abs(await nowT() - 2.5) < 0.02 && Math.abs(parseFloat(await js(`$("time").textContent`)) - await nowT()) < 0.006, await js(`[$("time").textContent, $("ph").style.left]`));
  // the release sends its request from a 0 ms timer: until that has run, nothing is in flight and an earlier row's picture of 2.5 s would end the wait
  // below, so this seek's own request would be counted as the click's. A 0 ms timer set after the release runs after that one.
  await js(`new Promise(function (ok) { setTimeout(ok, 0); })`);
  await untilPage("the seek picture answered and no request in flight", `window.__frameInflight === 0 && window.__frameDone.some(function (x) { return Math.abs(x - 2.5) < 6e-4; })`);
  // a click with no move between press and release asks for one picture, the exact one of where it landed: no light drag picture first
  await js(`(function(){ var f = window.fetch; window.__clickFrames = []; window.fetch = function (u) { if (String(u).indexOf("/api/frame?") === 0) window.__clickFrames.push(+new URL(String(u), location.href).searchParams.get("scale")); return f.apply(this, arguments); }; window.__unclick = function () { window.fetch = f; }; })()`);
  await seekTo(1.5);
  await untilPage("click picture asked", `window.__clickFrames.length > 0 && !$("frame").classList.contains("none")`);
  await sleep(300);
  const clickFrames = await js(`window.__clickFrames`) as number[];
  await js(`window.__unclick()`);
  if (clickFrames.length !== 1) await dumpTrace("click row " + JSON.stringify(clickFrames));
  check("  a click (press and release, no move) asks for one picture, not a light one before the exact one", clickFrames.length === 1, clickFrames);
  {
    // Chrome sends a mousemove at the same spot when the page under a still pointer changes: that is no move, so still one picture
    await js(`window.__clickFrames = []; (function(){ var f = window.fetch; window.fetch = function (u) { if (String(u).indexOf("/api/frame?") === 0) window.__clickFrames.push(+new URL(String(u), location.href).searchParams.get("t")); return f.apply(this, arguments); }; window.__unclick = function () { window.fetch = f; }; })(); true`);
    const rb = await js(`(function(){var r=$("ruler").getBoundingClientRect();return {x:r.left + 2 * ${zoomPps},y:r.top+r.height/2}})()`);
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x: rb.x, y: rb.y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: rb.x, y: rb.y, button: "left" });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: rb.x, y: rb.y, button: "left", clickCount: 1 });
    await untilPage("still click picture asked", `window.__clickFrames.length > 0`);
    await sleep(300);
    const still = await js(`window.__clickFrames`) as number[];
    await js(`window.__unclick()`);
    check("  a click with a pointer event that does not move (Chrome's after a layout change) asks for one picture, of where it landed", still.length === 1 && Math.abs(still[0] - await nowT()) < 1e-3, { still, t: await nowT() });
  }

  // the Apply-ops box: real clicks on the button, batches from the textarea
  const opsBox = async (text: string) => {
    await js(`(function(){$("msg").className = ""; $("msg").textContent = ""; $("ops").value = ${JSON.stringify(text)}; $("applyo").scrollIntoView({ block: "nearest" });})()`);
    await click("#applyo");
  };
  await opsBox(JSON.stringify([{ op: "add_marker", t: 2, label: "beat" }]));
  check("a marker added from the Apply-ops box lands in project.json", await untilFile((tl) => (tl.markers ?? []).length === 1 && tl.markers[0].t === 2 && tl.markers[0].label === "beat"), load().markers);
  check("  and the ruler shows it at its time", await untilPage("marker shown", `${atRev(load().revision)} && document.querySelectorAll("#ruler .marker").length === 1 && parseFloat(document.querySelector("#ruler .marker").style.left) === 2 * ${zoomPps}`),
    await js(`[document.querySelectorAll("#ruler .marker").length, ${shownRev}]`));
  { // the undo stack at its cap: the page's next edit deletes the oldest entry, and its message says so
    const fillers = fillUndo(dir);
    const revCap = load().revision;
    await opsBox(JSON.stringify([{ op: "add_marker", t: 2.2, label: "cap-notice" }]));
    check("an edit from the page that pushes the history past its cap says in the message box that the oldest entry was deleted", await untilPage("history notice", `${atRev(revCap + 1)} && ${droppedMsg(revCap + 1)}`),
      await js(`$("msg").textContent`));
    for (const f of fillers) rmSync(f, { force: true });
    await applyLatest(dir, [{ op: "clear_markers", match: "cap-notice" }]); // the rows below count the markers
    await untilPage("cap marker gone", `${atRev(load().revision)} && document.querySelectorAll("#ruler .marker").length === 1`);
  }
  const revOk = load().revision;
  await opsBox(JSON.stringify([
    { op: "add_clip", track: "g", type: "color", color: "blue", id: "gv", at: 0, duration: 0.4 },
    { op: "update_clip", id: "gv", set: { opacity: 0.5 } },
  ]));
  check("a valid batch from the Apply-ops box lands whole", await untilFile((tl) => clipIn(tl, "gv")?.opacity === 0.5 && tl.revision > revOk), clipIn(load(), "gv"));
  await settled();
  const fileBefore = readFileSync(join(dir, "project.json"), "utf8"), revBefore = load().revision;
  await opsBox(JSON.stringify([
    { op: "add_clip", track: "g", type: "color", color: "green", id: "gx", at: 1, duration: 1 },
    { op: "remove_clip", id: "no-such-clip" },
  ]));
  check("an invalid batch shows an error and project.json is unchanged (the valid op before the bad one is not applied)", await untilPage("batch error", `$("msg").className === "err"`)
    && readFileSync(join(dir, "project.json"), "utf8") === fileBefore && !clipIn(load(), "gx") && await js(shownRev) === revBefore, { msg: await js(`$("msg").textContent`), rev: load().revision, revBefore });
  await opsBox("[{");
  check("text that is not JSON shows an error and project.json is unchanged", await untilPage("json error", `$("msg").className === "err"`) && readFileSync(join(dir, "project.json"), "utf8") === fileBefore, await js(`$("msg").textContent`));

  // conflict: the page stops following the project (its event stream is closed), another writer edits, then the page edits on its stale revision
  await js(`window.__es.forEach(function (e) { e.close(); })`);
  const revStale = load().revision;
  await applyLatest(dir, [{ op: "add_marker", t: 2.8, label: "outside" }]);
  await sleep(500); // the project file is polled every 150 ms: a live stream would have delivered the outside edit by now
  check("precondition: the page still shows the revision from before the outside edit", await js(shownRev) === revStale && load().revision === revStale + 1, { page: await js(shownRev), file: load().revision, revStale });
  await opsBox(JSON.stringify([{ op: "add_marker", t: 3.1, label: "from the page" }]));
  check("an edit from a stale page reports a conflict", await untilPage("conflict", `$("msg").className === "err" && $("msg").textContent.indexOf("[conflict]") === 0`), await js(`$("msg").textContent`));
  check("  and project.json keeps the outside edit and has nothing from the page", load().revision === revStale + 1 && JSON.stringify((load().markers ?? []).map((m: any) => m.label)) === `["beat","outside"]`, { rev: load().revision, markers: load().markers });
  await js(`location.reload()`);
  check("a reloaded page shows the project as it is, outside edit included", await untilPage("reloaded", `${atRev(load().revision)} && document.querySelectorAll("#ruler .marker").length === 2`), await js(`[$("rev").textContent, document.querySelectorAll("#ruler .marker").length]`));

  await applyLatest(dir, [{ op: "remove_track", id: "g" }, { op: "clear_markers" }], { allowLargeDelete: true });
  await untilPage("gesture clips gone", `!${node("gm")} && document.querySelectorAll("#ruler .marker").length === 0 && ${atRev(load().revision)}`);
  await seekTo(tStart);

  console.log("compound");
  await click(`[data-id="${cmpId}"]`, { count: 2 });
  check("double-click opens the compound", await untilPage("nested view", `document.querySelectorAll("#lanes .clip").length === 2 && $("crumbs").textContent.indexOf("${cmpId}") > 0`),
    await js(`$("crumbs").textContent`));
  check("nested clips drawn at their timeline time", await js(`Math.abs(parseFloat(document.querySelector('[data-id="img1"]').style.left) - 2 * ${zoomPps}) < 1`),
    await js(`document.querySelector('[data-id="img1"]').style.left`));
  check("nested keyframes show as ticks", await js(`document.querySelectorAll('[data-id="img1"] .kf').length === 2`));
  await click(`[data-id="img1"]`);
  check("nested clip is read-only (expand to edit)", await untilPage("ro", `$("selinfo").textContent.indexOf("expand") > 0 && __off("applyc") && $("insp").readOnly && __off("kfadd")`));
  await shot("compound-open");
  await js(`document.querySelector("#crumbs a").click()`);
  check("breadcrumb back to the timeline", await untilPage("top view", `document.querySelectorAll("#lanes .clip").length === 3 && ${atTop}`));
  await click(`[data-id="${cmpId}"]`);
  await untilPage("expand button", `$("expc").style.display === ""`);
  await js(`$("expc").click()`);
  check("Expand -> expand_compound", await untilFile((tl) => !clipIn(tl, cmpId) && clipIn(tl, "img1") && clipIn(tl, "vid2")));
  await untilPage("regroup", `!!document.querySelector('#regroups button[data-group="${cmpId}"]')`);
  await click(`[data-id="img1"]`);
  await js(`(function(){var c=JSON.parse($("insp").value); c.duration=1.2; $("insp").value=JSON.stringify(c); $("applyc").click();})()`);
  check("edit the expanded clip", await untilFile((tl) => clipIn(tl, "img1")?.duration === 1.2));
  await untilPage("regroup after edit", `!!document.querySelector('#regroups button') && ${atRev(load().revision)}`);
  await js(`document.querySelector('#regroups button[data-group="${cmpId}"]').click()`);
  check("Regroup -> make_compound with the same id + name", await untilFile((tl) => {
    const c = clipIn(tl, cmpId);
    return c?.type === "compound" && c.name === "tail" && c.tracks.flatMap((t: any) => t.clips).some((x: any) => x.id === "img1" && x.duration === 1.2);
  }), clipIn(load(), cmpId));
  await untilPage("regrouped", atRev(load().revision));
  await click(`[data-id="vid1"]`);
  await click(`[data-id="txt1"]`, { shift: true });
  await untilPage("group", `$("group").style.display === "" && $("group").textContent.indexOf("2") > 0`) || console.log(await js(`[$("selinfo").textContent, $("group").textContent]`));
  await js(`$("group").click()`);
  check("shift-select + Group -> make_compound", await untilFile((tl) => tl.tracks.find((t: any) => t.id === "main").clips.length === 2 && !clipIn(tl, "vid1")));

  console.log("regroup buttons come from the project");
  const btns = `[].map.call(document.querySelectorAll("#regroups button"), function (b) { return b.dataset.group; }).sort().join()`;
  check("no button once everything is regrouped", await untilPage("none", `${btns} === ""`), await js(btns));
  await applyLatest(dir, [
    { op: "add_clip", track: "q", type: "color", color: "red", id: "qa", at: 0, duration: 1 },
    { op: "add_clip", track: "q", type: "color", color: "blue", id: "qb", at: 1, duration: 1 },
    { op: "add_clip", track: "q", type: "color", color: "green", id: "qc", at: 2, duration: 1 },
    { op: "make_compound", ids: ["qa", "qb"], id: "ga" },
    { op: "make_compound", ids: ["qc"], id: "gb", name: "solo" },
  ]);
  await untilPage("compounds", `!!${node("ga")} && !!${node("gb")}`);
  await click(`[data-id="ga"]`);
  await untilPage("expand ga", `$("expc").style.display === ""`);
  await js(`$("expc").click()`);
  await untilFile((tl) => !clipIn(tl, "ga") && clipIn(tl, "qa"));
  await untilPage("one button", `${btns} === "ga" && ${atRev(load().revision)}`);
  // an expand made through the API (an agent, not the page) shows its button too
  await applyLatest(dir, [{ op: "expand_compound", id: "gb" }]);
  check("two expands (page + agent) give two Regroup buttons", await untilPage("two buttons", `${btns} === "ga,gb"`), await js(btns));
  await reload();
  check("the buttons survive a page reload", await untilPage("reloaded", `$("rev").textContent !== "" && ${btns} === "ga,gb"`), await js(btns));
  await applyLatest(dir, [{ op: "split_clip", id: "qb", at: 1.5 }]);
  await untilPage("split seen", `document.querySelectorAll('[data-id="qb"]').length === 1 && ${atRev(load().revision)}`);
  await js(`document.querySelector('#regroups button[data-group="ga"]').click()`);
  check("split, then Regroup takes both halves", await untilFile((tl) => {
    const c = clipIn(tl, "ga");
    return c?.type === "compound" && c.tracks.flatMap((t: any) => t.clips).length === 3 && !tl.tracks.flatMap((t: any) => t.clips).some((x: any) => x.group?.id === "ga");
  }), clipIn(load(), "ga"));
  check("the other group keeps its button", await untilPage("gb only", `${btns} === "gb"`), await js(btns));
  await js(`document.querySelector('#regroups button[data-group="gb"]').click()`);
  check("Regroup keeps the compound's name", await untilFile((tl) => clipIn(tl, "gb")?.name === "solo"), clipIn(load(), "gb"));
  await untilPage("regrouped all", `${btns} === "" && ${atRev(load().revision)}`);

  console.log("retimed compounds in the nested view");
  // expected placement = render's formula (render.ts subT): a nested time u plays at s + (u - in) / speed, level by level
  const place = (levels: { s: number; in: number; v: number }[], u: number) => levels.reduceRight((x, l) => l.s + (x - l.in) / l.v, u);
  const at = (levels: { s: number; in: number; v: number }[], u: number, du: number) => ({ left: place(levels, u), width: place(levels, u + du) - place(levels, u) });
  const near = (a: number, b: number) => Math.abs(a - b) < 0.02;
  const boxOf = (id: string) => js(`(function(){var e=document.querySelector('[data-id="${id}"]');return {left:parseFloat(e.style.left)/${zoomPps},width:parseFloat(e.style.width)/${zoomPps},off:e.classList.contains("off")}})()`);
  const same = (b: any, w: { left: number; width: number }) => !!b && near(b.left, w.left) && near(b.width, w.width);
  await applyLatest(dir, [
    { op: "add_clip", track: "n", type: "color", color: "red", id: "ra", at: 1, duration: 1 },
    { op: "add_clip", track: "n", type: "color", color: "blue", id: "rb", at: 2, duration: 2 },
    { op: "add_clip", track: "n", type: "color", color: "green", id: "rc", at: 5, duration: 1 },
    { op: "set_keyframes", id: "rb", prop: "opacity", keyframes: [[0, 1], [1, 0.5]] },
    { op: "make_compound", ids: ["ra", "rb", "rc"], id: "cs2" },
    { op: "update_clip", id: "cs2", set: { start: 2, in: 1, speed: 2, duration: 1.5 } },
  ]);
  await untilPage("speed-2 compound", `!!${node("cs2")}`);
  await click(`[data-id="cs2"]`, { count: 2 });
  await untilPage("nested view", `!(${atTop}) && !!document.querySelector('[data-id="rb"]')`);
  const L1 = [{ s: 2, in: 1, v: 2 }];
  const [ba, bb, bc] = [await boxOf("ra"), await boxOf("rb"), await boxOf("rc")];
  check("speed-2 compound, in 1: nested clips sit where render plays them", same(ba, at(L1, 0, 1)) && same(bb, at(L1, 1, 2)) && same(bc, at(L1, 4, 1)), { ba, bb, bc, want: [at(L1, 0, 1), at(L1, 1, 2), at(L1, 4, 1)] });
  check("clips outside the visible window are dimmed, the one inside is not", ba.off && !bb.off && bc.off, { ba, bb, bc });
  await click(`[data-id="rb"] .kf[data-t="1"]`);
  const tk = await nowT();
  check("clicking a nested tick seeks to the timeline time render plays it at", near(tk, place(L1, 1 + 1)), { t: tk, want: place(L1, 2) });
  await js(`document.querySelector("#crumbs a").click()`);
  await untilPage("top view", atTop);
  await applyLatest(dir, [
    { op: "add_clip", track: "m", type: "color", color: "red", id: "x1", at: 1, duration: 2 },
    { op: "add_clip", track: "m", type: "color", color: "blue", id: "x2", at: 3, duration: 2 },
    { op: "make_compound", ids: ["x1", "x2"], id: "ci" },
    { op: "update_clip", id: "ci", set: { start: 2, in: 1, speed: 2, duration: 1.5 } },
    { op: "make_compound", ids: ["ci"], id: "co" },
    { op: "update_clip", id: "co", set: { start: 1, in: 0.25, speed: 0.5, duration: 3 } },
  ]);
  await untilPage("two-level compound", `!!${node("co")}`);
  await click(`[data-id="co"]`, { count: 2 });
  await untilPage("outer open", `!(${atTop}) && !!document.querySelector('[data-id="ci"]')`);
  await click(`[data-id="ci"]`, { count: 2 });
  await untilPage("inner open", `document.querySelectorAll("#crumbs a").length === 2 && !!document.querySelector('[data-id="x2"]')`);
  const L2 = [{ s: 1, in: 0.25, v: 0.5 }, { s: 0, in: 1, v: 2 }];
  const [bx1, bx2] = [await boxOf("x1"), await boxOf("x2")];
  check("two levels (speed 0.5 outside, speed 2 inside): nested clips sit where render plays them", same(bx1, at(L2, 0, 2)) && same(bx2, at(L2, 2, 2)), { bx1, bx2, want: [at(L2, 0, 2), at(L2, 2, 2)] });
  await js(`document.querySelector("#crumbs a").click()`);
  await untilPage("top view again", atTop);
  // a stamp whose compound id is a clip nested inside another compound: the server's make_compound from would answer "exists", so no button
  await applyLatest(dir, [{ op: "add_clip", track: "q", type: "color", color: "red", id: "gz", at: 4, duration: 1, group: { id: "x1", track: "q" } }]);
  await untilPage("stamped clip", `!!document.querySelector('[data-id="gz"]')`);
  check("no Regroup button for a group id that exists nested", await js(`${btns} === ""`), await js(btns));
  await applyLatest(dir, [{ op: "remove_clip", id: "gz" }]);
  // a nested clip with a 0.5 s transition in a speed-2 compound: render plays the nested 0.5 s in 0.25 s
  await applyLatest(dir, [
    { op: "add_clip", track: "w", type: "color", color: "red", id: "wa", at: 0, duration: 2 },
    { op: "add_clip", track: "w", type: "color", color: "blue", id: "wb", at: 1.5, duration: 2, transition: { type: "crossfade", duration: 0.5 } },
    { op: "make_compound", ids: ["wa", "wb"], id: "cw" },
    { op: "update_clip", id: "cw", set: { speed: 2, duration: 1.75 } },
  ]);
  await untilPage("transition compound", `!!${node("cw")}`);
  await click(`[data-id="cw"]`, { count: 2 });
  await untilPage("transition nested view", `!(${atTop}) && !!document.querySelector('[data-id="wb"] .tr')`);
  const trw = await js(`parseFloat(document.querySelector('[data-id="wb"] .tr').style.width) / ${zoomPps}`);
  check("nested transition overlay is as wide as render plays it (0.5 s / speed 2)", near(trw, 0.5 / 2), trw);
  await js(`document.querySelector("#crumbs a").click()`);
  await untilPage("top view after transition", atTop);

  console.log("previews/ui");
  await js(`$("sheet").click()`);
  check("contact sheet lands in previews/ui/", await untilPage("sheet", `document.querySelector("#out img") && document.querySelector("#out img").src.indexOf("/files/previews/ui/") > 0`, 30_000));
  check("sheet image loads", await untilPage("sheet img", `document.querySelector("#out img").naturalWidth > 0`));

  const mapLabel = 'document.querySelector("#out details summary")?.textContent';
  check("the sheet includes a tile map", await js(`${mapLabel} === "Clips by tile" && document.querySelectorAll("#out details div").length > 0`));
  await lang("vi");
  check("the sheet map follows the language switch", await untilPage("sheet map vi", `${mapLabel} === "Clip trong từng ô"`));
  await lang("en");
  console.log("keyboard");
  await js(`document.activeElement.blur()`);
  // a render is under way while the Render button is disabled; a play while the Play button no longer reads "Play"
  await js(`(function(){ var f = window.fetch; window.renderBodies = []; window.fetch = function (u, o) { if (String(u) === "/api/render") window.renderBodies.push(JSON.parse(o.body)); return f.apply(this, arguments); }; return true; })()`);
  check("Tab reaches Render, and Space on it starts a render, not play", await tabTo(`e.id === "render"`)
    && (await SPACE(), await untilPage("render started", `__off("render") || !!document.querySelector("#out a")`)) && await js(`$("play").textContent === "Play" && $("video").style.display === "none"`),
    await js(`[document.activeElement.id, __off("render"), $("play").textContent]`));
  check("  it sends the Draft checkbox (ticked by default) as draft", await js(`window.renderBodies.length === 1 && window.renderBodies[0].draft === true && $("draft").checked`), await js(`window.renderBodies`));
  check("  that render finishes", await untilPage("render done", `!!document.querySelector("#out a") && !__off("render")`, 120_000), await js(`[$("msg").textContent, __off("render")]`));
  check("  an h264 MP4 offers View in editor without asking the browser about HEVC", await js(`!!$("view-output") && window.__hvcAsked === 0`), await js(`[!!$("view-output"), window.__hvcAsked]`));
  await click("#view-output");
  check("the draft loads as a playable MP4 inside the editor and has a download action",
    await untilPage("draft player", `$("render-player").open && $("render-video").readyState >= 2 && $("render-video").duration > 0`)
    && await js(`document.querySelector("#out a[download]").href === $("render-video").src`));
  await viewport(1440, 500);
  check("  in a short window the whole player, controls included, stays on screen",
    await untilPage("player fits", `$("render-video").getBoundingClientRect().height > 100 && $("render-video").getBoundingClientRect().bottom <= innerHeight && $("render-player").scrollHeight <= $("render-player").clientHeight`),
    await js(`[JSON.stringify($("render-video").getBoundingClientRect()), innerHeight, $("render-player").scrollHeight, $("render-player").clientHeight]`));
  await viewport(1440);
  await press("Escape", "Escape", 27);
  await dialogShort("render-player");
  check("  Escape closes the player and unloads the video", await untilPage("draft player closed", `!$("render-player").open && !$("render-video")`), await js(`[$("render-player").open, !!$("render-video")]`));
  { // the player has its full size before the video's metadata: its bytes are held (the DevTools Fetch domain) while the dialog is measured
    const held: string[] = [];
    const listen = (m: MessageEvent) => { const msg = JSON.parse(String(m.data)); if (msg.sessionId === sessionId && msg.method === "Fetch.requestPaused") held.push(msg.params.requestId); };
    ws!.addEventListener("message", listen);
    const boxes = () => js(`[].map.call([$("render-video"), document.querySelector('#render-player button[aria-label="Close"]')], function (n) { var r = n.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })`);
    let before: unknown, after: unknown, waiting = false;
    try {
      await page("Network.enable");
      await page("Network.setCacheDisabled", { cacheDisabled: true });
      await page("Fetch.enable", { patterns: [{ urlPattern: "*/files/renders/*" }] });
      await click("#view-output");
      waiting = await until(() => held.length > 0, 8000)
        && await untilPage("player settled, no metadata", `$("render-player").open && !!$("render-video") && $("render-video").readyState === 0 && !$("render-player").getAnimations().length`);
      if (waiting) before = await boxes();
      await page("Fetch.disable");
      if (await untilPage("held metadata", `$("render-video").readyState >= 1`)) after = await boxes();
    } finally {
      await page("Fetch.disable").catch(() => {});
      await page("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      ws!.removeEventListener("message", listen);
    }
    check("  the video's metadata arriving moves neither the video nor the Close button", waiting && !!after && JSON.stringify(before) === JSON.stringify(after), { waiting, before, after });
    await press("Escape", "Escape", 27);
    await untilPage("player closed after the held metadata", `!$("render-player").open && !$("render-video")`);
  }
  await click("#view-output");
  await untilPage("draft player again", `$("render-player").open && !!$("render-video")`);
  const closeBtn = `#render-player button[aria-label="Close"]`;
  check("  its Close button closes it too", await untilPage("Close button", `!!document.querySelector(${JSON.stringify(closeBtn)})`)
    && (await click(closeBtn), await untilPage("draft player closed by Close", `!$("render-player").open && !$("render-video")`)), await js(`[$("render-player").open, !!$("render-video")]`));
  await click("#play");
  const playing = await untilPage("timeline playing", `$("play").textContent === "Stop"`, 120_000);
  await click("#view-output");
  const overPlay = await untilPage("player over the timeline", `$("render-player").open`);
  // read once, as soon as the player is open: the timeline's draft lasts seconds, and its own end would stop it too
  check("viewing the render stops the timeline's playback first", playing && overPlay && await js(`$("play").textContent === "Play" && $("video").paused && $("video").style.display === "none"`),
    { playing, overPlay, now: await js(`[$("render-player").open, $("play").textContent, $("video").paused]`) });
  await press("Escape", "Escape", 27);
  await untilPage("draft player closed after the stop", `!$("render-player").open`);
  // a Play still being prepared would start the timeline's video behind the player: the request is held here, so the button is seen while it waits
  await js(`(function(){ var f = window.fetch; window.__heldPlays = 0; window.fetch = function (u, o) { var self = this, a = arguments;
    if (String(u) === "/api/render" && JSON.parse(o.body).play && !window.__releasePlay) { window.__heldPlays++; return new Promise(function (ok) { window.__releasePlay = ok; }).then(function () { return f.apply(self, a); }); }
    return f.apply(this, arguments); }; return true; })()`);
  await click("#play");
  check("  while a Play is being prepared, View in editor is disabled",
    await untilPage("play held", `window.__heldPlays === 1 && $("play").textContent !== "Play" && $("play").textContent !== "Stop"`) && await js(`__off("view-output")`),
    await js(`[window.__heldPlays, $("play").textContent, __off("view-output")]`));
  await js(`window.__releasePlay && window.__releasePlay()`);
  await untilPage("held play playing", `$("play").textContent === "Stop"`, 120_000);
  await click("#play");
  await untilPage("held play stopped", `$("play").textContent === "Play" && !__off("view-output")`);

  // one Play intent at a time: an answer for a Play that was stopped, or moved off by a seek, never starts the video or moves the playhead
  await js(`(function(){ var f = window.fetch; window.__hold = []; window.__plays = []; window.fetch = function (u, o) { var self = this, a = arguments;
    if (String(u) === "/api/render" && JSON.parse(o.body).play) { window.__plays.push(JSON.parse(o.body)); if (window.__holdPlays) return new Promise(function (ok) { window.__hold.push(function () { ok(f.apply(self, a)); }); }); }
    return f.apply(this, arguments); }; window.__holdPlays = true; return true; })()`);
  await seekTo(0.5);
  await click("#play");
  await untilPage("stale play held", `window.__hold.length === 1`);
  await click("#play"); // Stop while it is being prepared
  const stopped = await untilPage("stopped before the answer", `$("play").textContent === "Play"`);
  await js(`window.__holdPlays = false; window.__hold.splice(0).forEach(function (go) { go(); })`);
  await sleep(1500);
  check("a Play stopped while it is prepared does not start when its answer comes", stopped && await js(`$("play").textContent === "Play" && $("video").style.display === "none" && $("video").paused`) && Math.abs(await nowT() - 0.5) < 0.02,
    await js(`[$("play").textContent, $("video").style.display, $("time").textContent]`));
  await js(`window.__holdPlays = true`);
  await click("#play");
  await untilPage("second play held", `window.__hold.length === 1`);
  await seekTo(1.5);
  await js(`window.__holdPlays = false; window.__hold.splice(0).forEach(function (go) { go(); })`);
  await sleep(1500);
  check("a seek while a Play is prepared ends that Play: the playhead stays where the seek put it", await js(`$("play").textContent === "Play" && $("video").style.display === "none"`) && Math.abs(await nowT() - 1.5) < 0.02,
    await js(`[$("play").textContent, $("time").textContent]`));
  // a new revision while a Play is prepared: the Play starts again at the new revision, from where it was asked
  await js(`window.__holdPlays = true; window.__plays = []`);
  await click("#play");
  await untilPage("third play held", `window.__hold.length === 1`);
  await applyLatest(dir, [{ op: "add_marker", t: 0.7, label: "intent" }]);
  const again = await untilPage("play asked again", `window.__plays.length === 2`);
  const asked = await js(`window.__plays`);
  await js(`window.__holdPlays = false; window.__hold.splice(0).forEach(function (go) { go(); })`);
  check("a new revision while a Play is prepared asks again from the same time; the old answer is dropped",
    again && asked[0].start === asked[1].start && await untilPage("restarted play plays", `$("play").textContent === "Stop"`, 120_000), asked);
  await click("#play");
  await untilPage("intent play stopped", `$("play").textContent === "Play"`);
  await applyLatest(dir, [{ op: "clear_markers", match: "intent" }]);
  await untilPage("intent marker gone", atRev(load().revision));
  await js(`window.__holdPlays = false`);
  await applyLatest(dir, [{ op: "add_marker", t: 0.5 }]);
  await untilPage("marker seen", `${atRev(load().revision)} && !__off("undo")`);
  const rev0 = load().revision;
  await click("#undo");
  check("a mouse click on Undo undoes", await untilFile((tl) => tl.revision > rev0 && !(tl.markers ?? []).some((m: any) => m.t === 0.5)), load().markers);
  await untilPage("undo seen", atRev(load().revision));
  await SPACE();
  check("after that click, Space plays", await untilPage("play started", `$("play").textContent !== "Play" || $("video").style.display !== "none"`), await js(`[document.activeElement.id, $("play").textContent]`));
  check("  the play draft starts the video", await untilPage("playing", `$("play").textContent === "Stop"`, 120_000), await js(`[$("play").textContent, $("msg").textContent]`));
  check("  and says its loudness is not the export's", await js(`!!$("vlevel") && $("vlevel").textContent === ${JSON.stringify(t("previewLevel"))}`), await js(`$("vlevel") && $("vlevel").textContent`));
  // the stream running dry (the render behind the video) is said while it lasts, and goes when frames come again; nothing else changes
  await js(`$("video").dispatchEvent(new Event("waiting"))`);
  const starvedShown = await untilPage("starved", `!!$("vbuf") && $("vbuf").textContent === ${JSON.stringify(t("previewStarved"))} && $("play").textContent === "Stop"`);
  await js(`$("video").dispatchEvent(new Event("playing"))`);
  check("  a stall says the preview is waiting for the render, until the video plays again", starvedShown && await untilPage("unstarved", `!$("vbuf") && $("play").textContent === "Stop"`), await js(`[$("vbuf") && $("vbuf").textContent, $("play").textContent]`));
  await SPACE();
  check("  and Space stops it", await untilPage("stopped", `$("video").style.display === "none" && $("play").textContent === "Play"`), await js(`[$("video").style.display, $("play").textContent]`));
  // a stop right after the play started: play() is interrupted. The hook installed with the others pauses the video the moment play() is called (a real Play, a real draft).
  const errsPlay = consoleErrors.length;
  await js(`window.__pauseAfterPlay = true`);
  await click("#play");
  const cut = await untilPage("an interrupted play", `$("play").textContent === "Stop" && window.__cutPlays > 0`, 120_000);
  await js(`window.__pauseAfterPlay = false`);
  await sleep(300);
  check("a play interrupted by an immediate stop raises no page exception", cut && consoleErrors.length === errsPlay, { cut, errors: consoleErrors.slice(errsPlay) });
  await click("#play");
  await untilPage("stopped after the interrupted play", `$("video").style.display === "none" && $("play").textContent === "Play"`);
  // no clip selected, as after opening a compound and coming back: the tab stop is then the first clip in time order
  await click(`[data-id="cw"]`, { count: 2 });
  await untilPage("nested view", `!(${atTop}) && !!document.querySelector('[data-id="wb"]')`);
  await js(`document.querySelector("#crumbs a").click()`);
  await untilPage("top view", atTop);
  await js(`document.activeElement.blur()`);
  const byTime = `[].slice.call(document.querySelectorAll("#lanes .clip")).map(function (n, i) { return [parseFloat(n.style.left), i, n.dataset.id]; }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; }).map(function (x) { return x[2]; })`;
  const order = await js(byTime) as string[];
  const typeOf = Object.fromEntries(load().tracks.flatMap((t: any) => t.clips).map((c: any) => [c.id, c.type]));
  const selected = (id: string) => `$("selinfo").textContent.indexOf(${JSON.stringify(id + " on ")}) === 0`; // the inspector's header names the selected clip
  check("exactly one clip is in the tab order, the others are -1, each is a button with a label naming its id and type", await js(`(function(){
    var n = [].slice.call(document.querySelectorAll("#lanes .clip")), type = ${JSON.stringify(typeOf)};
    return n.filter(function (x) { return x.tabIndex === 0; }).length === 1 && n.every(function (x) { return x.getAttribute("role") === "button" && x.getAttribute("aria-label").indexOf(x.dataset.id + ", " + type[x.dataset.id] + ", ") === 0; });
  })()`));
  check("Tab reaches the clips at the one tab stop", await tabTo(`e.classList.contains("clip")`) && await js(`document.activeElement.dataset.id`) === order[0], await js(`[document.activeElement.dataset.id, ${JSON.stringify(order)}]`));
  const t0 = await nowT(), onClip = await modKey("ArrowRight");
  check("Alt/Cmd/Ctrl+Right on a keyboard-focused clip stays the browser's: not cancelled, the focus does not walk, the playhead stays", onClip.every(([, cancelled]) => !cancelled) && await js(`document.activeElement.dataset.id`) === order[0] && await nowT() === t0, [onClip, await js(`document.activeElement.dataset.id`)]);
  await press("ArrowRight", "ArrowRight", 39);
  check("Right moves the focus to the next clip in time order and does not move the playhead", await js(`document.activeElement.dataset.id`) === order[1] && await nowT() === t0 && await js(`document.activeElement.tabIndex`) === 0, await js(`[document.activeElement.dataset.id, $("time").textContent]`));
  await press("ArrowLeft", "ArrowLeft", 37);
  await press("ArrowRight", "ArrowRight", 39);
  await ENTER();
  check("Enter selects the focused clip and the inspector shows it", await untilPage("keyboard selection", `${selected(order[1])} && JSON.parse($("insp").value).id === ${JSON.stringify(order[1])}`), await js(`$("selinfo").textContent`));
  await press("ArrowLeft", "ArrowLeft", 37);
  await SPACE();
  check("Space on a keyboard-focused clip selects it, as Enter does", await untilPage("space selection", selected(order[0])), await js(`[$("selinfo").textContent, document.activeElement.dataset.id]`));
  await press("ArrowRight", "ArrowRight", 39);
  await js(`$("scroll").scrollLeft = 0`);
  await applyLatest(dir, [{ op: "add_marker", t: 0.7 }]);
  check("the focus stays on that clip, by id, after an apply redraws the timeline", await untilPage("rebuilt", `${atRev(load().revision)} && document.activeElement.dataset.id === ${JSON.stringify(order[1])}`), await js(`[document.activeElement.className, document.activeElement.dataset && document.activeElement.dataset.id]`));
  await press("ArrowRight", "ArrowRight", 39);
  check("  and it is still keyboard focus: Right walks on to the next clip", await js(`document.activeElement.dataset.id`) === order[2], await js(`document.activeElement.dataset.id`));
  const tt = await nowT();
  await click(`[data-id="${order[0]}"]`);
  await press("ArrowRight", "ArrowRight", 39);
  check("after a mouse click on another top-level clip, Right steps the playhead instead of walking from the keyboard-focused clip", Math.abs(await nowT() - (tt + 1 / 30)) < 1e-3 && await js(selected(order[0])), await js(`[${tt}, $("time").textContent, $("selinfo").textContent, document.activeElement.className]`));
  // a nested clip takes focus from a mouse click (its mousedown does not cancel the default): the page's keys keep working there
  await click(`[data-id="cs2"]`, { count: 2 });
  await untilPage("nested view", `!(${atTop}) && !!document.querySelector('[data-id="rb"]')`);
  await click(`[data-id="rb"]`);
  const tm = await nowT();
  await js(`window.freeArrows = 0; window.addEventListener("keydown", function (e) { if (/^Arrow(Left|Right)$/.test(e.key) && !e.altKey && !e.metaKey && !e.ctrlKey && !e.defaultPrevented) window.freeArrows++; })`); // an uncancelled arrow also scrolls the timeline (animated), under the next ruler click
  await press("ArrowRight", "ArrowRight", 39);
  check("after a mouse click on a clip that took focus, Right steps the playhead instead of walking the clips", Math.abs(await nowT() - (tm + 1 / 30)) < 1e-3 && await js(`document.activeElement.dataset.id`) === "rb", await js(`[$("time").textContent, document.activeElement.dataset.id, ${tm}]`));
  await js(`document.querySelector("#crumbs a").click()`);
  await untilPage("top view", atTop);
  await js(`document.activeElement.blur()`);
  await seekTo(1);
  const onPage = await modKey("ArrowRight");
  check("with no clip focused, Alt/Cmd/Ctrl+Right stays the browser's: not cancelled, the playhead stays", onPage.every(([, cancelled]) => !cancelled) && Math.abs(await nowT() - 1) < 1e-3, [onPage, await js(`$("time").textContent`)]);
  await press("ArrowRight", "ArrowRight", 39);
  check("with no clip focused, Right still steps the playhead by a frame, and the page cancels the key (the browser does not also scroll the timeline)", Math.abs(await nowT() - (1 + 1 / 30)) < 1e-3 && await js(`window.freeArrows`) === 0, await js(`[$("time").textContent, window.freeArrows]`));

  // a playhead-only change (frame steps, a ruler seek) redraws the playhead and the time, not the clips: nothing in the lanes is touched
  await js(`(function(){ window.__laneRecs = []; if (window.__lo) window.__lo.disconnect(); window.__lo = new MutationObserver(function (l) { l.forEach(function (r) { var c = r.target.closest ? r.target.closest(".clip") : r.target.parentElement && r.target.parentElement.closest(".clip");
    window.__laneRecs.push({ clip: c ? c.dataset.id : null, type: r.type, attr: r.attributeName }); }); }); window.__lo.observe($("lanes"), { subtree: true, attributes: true, childList: true, characterData: true }); return 1; })()`);
  const tBefore = await nowT();
  for (let i = 0; i < 5; i++) await press("ArrowRight", "ArrowRight", 39);
  await seekTo(1.5);
  await sleep(300);
  const phRecs = await js(`window.__laneRecs.splice(0)`);
  check("a playhead-only change (frame steps, a ruler seek) leaves the lanes untouched", phRecs.length === 0 && Math.abs(await nowT() - 1.5) < 0.02 && tBefore !== 1.5, phRecs.slice(0, 8));
  // selecting a clip changes the two clips it concerns (the one that was selected and the new one), not the others
  const before = await js(`[].map.call(document.querySelectorAll("#lanes .clip.sel"), function (n) { return n.dataset.id; })`) as string[];
  const pickId = await js(`[].map.call(document.querySelectorAll("#lanes .clip"), function (n) { return n.dataset.id; })`) as string[];
  const target = pickId.find((id) => !before.includes(id))!;
  await clickClip(target);
  await untilPage("clip selected", `!!document.querySelector("#lanes .clip.sel") && document.querySelector("#lanes .clip.sel").dataset.id === ` + JSON.stringify(target));
  await sleep(200);
  const selRecs = await js(`window.__laneRecs.splice(0)`) as { clip: string | null; type: string; attr: string }[];
  await js(`window.__lo.disconnect()`);
  const concerned = new Set([...before, target]);
  check("selecting a clip touches only the clip that was selected and the one that is now", selRecs.length > 0 && selRecs.every((r) => r.clip !== null && concerned.has(r.clip) && r.type === "attributes"), { concerned: [...concerned], recs: selRecs.slice(0, 12) });
  const revZ = load().revision;
  check("Tab reaches Contact sheet", await tabTo(`e.id === "sheet"`), await js(`document.activeElement.id`));
  await press("z", "KeyZ", 90, undefined, 2);
  check("Ctrl+Z on a keyboard-focused button still undoes", await untilFile((tl) => tl.revision > revZ), { rev: load().revision, revZ });

  console.log("page width");
  await applyLatest(dir, [{ op: "add_clip", track: "wide", type: "color", color: "gray", id: "wide1", at: 0, duration: 120 }]);
  await untilPage("wide timeline", `!!document.querySelector('[data-id="wide1"]') && ${atRev(load().revision)}`);
  await js(`(function(){var n = document.querySelector('[data-id="cw"]'); n.tabIndex = 0; n.focus(); $("scroll").scrollLeft = 600; window.scrolled = $("scroll").scrollLeft;})()`);
  await applyLatest(dir, [{ op: "add_marker", t: 0.9 }]);
  check("a rebuild with a clip focused leaves the timeline where it was scrolled", await untilPage("rebuilt at scroll", `${atRev(load().revision)} && document.activeElement.dataset.id === "cw"`) && await js(`window.scrolled > 0 && $("scroll").scrollLeft === window.scrolled`), await js(`[window.scrolled, $("scroll").scrollLeft]`));
  const errs0 = consoleErrors.length, weird = 'q"a\\b';
  await applyLatest(dir, [{ op: "add_clip", track: "idt", type: "color", color: "red", id: weird, at: 0, duration: 1 }]);
  await untilPage("odd id drawn", `!!${node(weird)}`);
  await js(`document.activeElement.blur()`);
  await clickClip(weird);
  await applyLatest(dir, [{ op: "add_marker", t: 0.95 }]);
  // every drawn clip has its own id (one node per id)
  check("a clip id with a quote and a backslash is drawn, is the tab stop when selected, and breaks no redraw", await untilPage("odd id redrawn", `${atRev(load().revision)} && ${node(weird)}.tabIndex === 0`)
    && await js(`(function(){var ids = [].map.call(document.querySelectorAll(".clip"), function (n) { return n.dataset.id; }); return new Set(ids).size === ids.length;})()`) && consoleErrors.length === errs0, { errors: consoleErrors.slice(errs0) });
  for (const w of [1000, 1440]) {
    await viewport(w); await sleep(200);
    const f = await js(`(function(){var r=function(id){return $(id).getBoundingClientRect().right}; return {w: innerWidth, scrollW: document.documentElement.scrollWidth, render: r("render"), side: r("side"), inner: $("scroll").scrollWidth, shown: $("scroll").clientWidth}})()`);
    check(`${w} px: a timeline far wider than the window scrolls inside the timeline; the page, Render and the side panel stay inside the window`,
      f.w === w && f.inner > f.shown && f.scrollW <= f.w && f.render <= f.w && f.side <= f.w, f);
  }

  console.log("a long timeline draws what is near its view");
  {
    const long = join(media, "late.wav"); // silent for 100 s, then a tone: the drawn bars must sit at the times they show
    ff("-f", "lavfi", "-i", "aevalsrc=if(gt(t\\,100)\\,0.9*sin(2*PI*440*t)\\,0):s=8000:d=200", long);
    await applyLatest(dir, [
      { op: "add_clip", track: "vz", type: "color", color: "red", id: "vz0", at: 30, duration: 1 },
      { op: "add_clip", track: "vz", type: "color", color: "blue", id: "vz1", at: 90, duration: 1 },
      { op: "add_track", id: "aw", kind: "audio" },
      { op: "add_clip", track: "aw", src: long, id: "lw", at: 0, duration: 200 },
    ]);
    await js(`$("scroll").scrollLeft = 0`);
    await untilPage("long timeline", `${atRev(load().revision)} && !!${node("lw")}`);
    const pps = await js(zoomPps) as number, box = await js(`$("scroll").clientWidth`) as number;
    const dom = await js(`({ clips: [].map.call(document.querySelectorAll("#lanes .clip"), function (n) { return n.dataset.id; }), ticks: document.querySelectorAll("#ruler .tick").length, inner: $("inner").offsetWidth })`);
    check("a clip far right of the view is not drawn; the ruler draws ticks near the view only; the timeline keeps its whole width",
      !dom.clips.includes("vz1") && dom.ticks < (3 * box) / pps + 4 && dom.inner > 200 * pps, { dom, pps, box });
    await clickClip("vz0");
    await untilPage("vz0 selected", `$("selinfo").textContent.indexOf("vz0 on ") === 0`);
    const scrolledTo = await js(`$("scroll").scrollLeft`) as number;
    check("  Tab reaches the selected clip, the tab stop", await tabTo(`e.dataset && e.dataset.id === "vz0"`, 240), await js(`document.activeElement.dataset.id`)); // every lane header adds its toggles before the clips
    const between = load().tracks.flatMap((t: any) => t.clips).filter((c: any) => Number(c.start ?? 0) > 30 && Number(c.start ?? 0) < 90).length;
    await press("ArrowRight", "ArrowRight", 39);
    check("  Right walks to the next clip in time order though it was not drawn: it is drawn, focused and scrolled into view",
      between === 0 && await untilPage("vz1 focused", `document.activeElement.dataset.id === "vz1" && (function(){ var r = document.activeElement.getBoundingClientRect(), s = $("scroll").getBoundingClientRect(); return r.left >= s.left && r.right <= s.right; })()`),
      await js(`[document.activeElement.dataset.id, $("scroll").scrollLeft, ` + scrolledTo + `]`));
    await press("ArrowLeft", "ArrowLeft", 37);
    check("  and Left walks back to the selected one, drawn where it is", await untilPage("vz0 focused", `document.activeElement.dataset.id === "vz0"`), await js(`document.activeElement.dataset.id`));
    // the waveform near 100 s: bars left of 100 s are silent, bars right of it loud, at the scroll that shows 100 s
    await js(`document.activeElement.blur(); $("scroll").scrollLeft = 100 * ${pps} - 300`);
    const at100 = await untilPage("wave near 100 s", `(function(){ var n = ${node("lw")}, s = n && n.querySelector(".wave"); if (!s) return false; var x0 = parseFloat(s.style.left || "0"); return x0 > 0 && x0 < 100 * ${pps} && x0 + s.width.baseVal.value > 100 * ${pps}; })()`);
    const bars = await js(`(function(){ var n = ${node("lw")}, s = n.querySelector(".wave"), x0 = parseFloat(s.style.left || "0");
      return { x0: x0, w: s.width.baseVal.value, clip: parseFloat(n.style.width), bars: s.querySelector("path").getAttribute("d").match(/M[^M]+/g).map(function (m) { var p = m.slice(1).split(/[ V]/).map(Number); return [x0 + p[0], p[2] - p[1]]; }) }; })()`);
    const quiet = bars.bars.filter(([x]: number[]) => x < 100 * pps - 4), loud = bars.bars.filter(([x]: number[]) => x > 100 * pps + 4);
    check("  an audio clip far wider than the view draws its bars around the view only, each at the time it shows",
      at100 && bars.bars.length < bars.clip / 2 && bars.w < bars.clip && quiet.length > 10 && loud.length > 10 && quiet.every(([, h]: number[]) => h <= 1.01) && loud.every(([, h]: number[]) => h > 10),
      { x0: bars.x0, w: bars.w, clip: bars.clip, n: bars.bars.length, quiet: quiet.slice(-3), loud: loud.slice(0, 3) });
    const drawn = await js(`document.querySelectorAll("#lanes .clip").length`) as number;
    check("  scrolled there, the far clip is drawn and the clips near 0 s are not", await untilPage("vz1 drawn", `!!${node("vz1")}`) && drawn < load().tracks.flatMap((t: any) => t.clips).length, drawn);
    const loudFile = join(media, "loud.wav");
    ff("-f", "lavfi", "-i", "aevalsrc=0.9*sin(2*PI*440*t):s=8000:d=200", loudFile);
    const lwAsset = load().tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "lw").asset;
    await applyLatest(dir, [{ op: "relink_asset", id: lwAsset, path: loudFile }]);
    check("  after relink_asset the waveform is the new file's: the bars before 100 s are loud now",
      await untilPage("relinked wave", `${atRev(load().revision)} && (function(){ var n = ${node("lw")}, s = n && n.querySelector(".wave"); if (!s) return false; var x0 = parseFloat(s.style.left || "0");
        return s.querySelector("path").getAttribute("d").match(/M[^M]+/g).map(function (m) { var p = m.slice(1).split(/[ V]/).map(Number); return [x0 + p[0], p[2] - p[1]]; }).filter(function (b) { return b[0] < 100 * ${pps} - 4; }).every(function (b) { return b[1] > 10; }); })()`),
      await js(`${node("lw")}.querySelector(".wave path").getAttribute("d").slice(0, 60)`));
    await js(`$("scroll").scrollLeft = 0`);
    await applyLatest(dir, [{ op: "remove_track", id: "vz" }, { op: "remove_track", id: "aw" }]);
    await untilPage("long timeline removed", atRev(load().revision));
  }

  console.log("timeline zoom, ruler edge drag, Play follow");
  {
    const zoom0 = await js(zoomPps) as number;
    await zoomTo(80);
    await js(`document.activeElement.blur(); $("scroll").scrollLeft = 2000`);
    // wide1 is 120 s from 0, so its drawn width gives the exact scale; a time is read off the ruler's left edge
    const pps = () => js(`parseFloat(${node("wide1")}.style.width) / 120`) as Promise<number>;
    const timeAt = async (x: number) => (x - await js(`$("ruler").getBoundingClientRect().left`)) / await pps();
    const screenOf = async (sec: number) => await js(`$("ruler").getBoundingClientRect().left`) + sec * await pps();
    const box = () => js(`(function(){var s=$("scroll"),r=s.getBoundingClientRect(),h=$("ruler").getBoundingClientRect();return {left:r.left+156,right:r.left+s.clientWidth,y:h.top+h.height/2,lane:h.bottom+30,mid:r.left+156+(s.clientWidth-156)/2}})()`);
    let b = await box();
    const wheel = (x: number, deltaY: number) => page("Input.dispatchMouseEvent", { type: "mouseWheel", x, y: b.lane, deltaX: 0, deltaY, modifiers: 2 });
    const scaled = (want: number) => untilPage("scale " + want, `Math.abs(parseFloat(${node("wide1")}.style.width) / 120 - ${want}) < 0.01`);
    for (const [deltaY, factor, way] of [[-100, 1.15, "in"], [100, 1 / 1.15, "out"]] as const) {
      const x = b.mid + 200, t0 = await timeAt(x), p0 = await pps();
      for (let i = 0; i < 3; i++) { await wheel(x, deltaY); await scaled(p0 * factor ** (i + 1)); }
      check(`Ctrl + wheel zooms ${way} around the pointer: the time under it stays under it`, Math.abs(await timeAt(x) - t0) * await pps() < 3, { t0, t1: await timeAt(x) });
    }
    // three wheel events between two frames, each in its own task as real ones are: one redraw, at the product of their steps. A busy machine can
    // draw a frame between two of those tasks, so the page's frame callbacks are held until all three events are out
    const p0 = await pps();
    const widths = await js(`new Promise(function (ok) { var n = ${node("wide1")}, seen = [], o = new MutationObserver(function () { seen.push(n.style.width); });
      o.observe(n, { attributes: true, attributeFilter: ["style"] });
      var next = function () { return new Promise(function (go) { var c = new MessageChannel(); c.port1.onmessage = go; c.port2.postMessage(0); }); };
      var raf = window.requestAnimationFrame, held = [];
      window.requestAnimationFrame = function (f) { return held.push(f); };
      (async function () {
        for (var i = 0; i < 3; i++) { $("scroll").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100, clientX: ${b.mid} })); await next(); await next(); }
        window.requestAnimationFrame = raf;
        held.forEach(function (f) { requestAnimationFrame(f); });
        requestAnimationFrame(function () { requestAnimationFrame(function () { o.disconnect(); ok(seen); }); });
      })(); })`) as string[];
    check("  wheel events of one frame make one redraw, with all their steps", widths.length === 1 && Math.abs(await pps() - p0 * 1.15 ** 3) < 0.01, { widths, p0, p1: await pps() });

    // the keyboard's zoom: around the playhead when it is in view, else around the middle of the view
    await zoomTo(80);
    await js(`document.activeElement.blur(); $("scroll").scrollLeft = 2000`);
    b = await box();
    const head = await timeAt(b.left + 300);
    await seekTo(head);
    await js(`document.activeElement.blur()`);
    const lineX = () => js(`(function(){var r=$("ph").getBoundingClientRect();return r.left+r.width/2})()`) as Promise<number>, headX = await lineX();
    await press("-", "Minus", 189, "-");
    await scaled(80 / 1.5);
    check("zoom out by key keeps the playhead where it is on screen", Math.abs(await lineX() - headX) < 3, { headX, now: await lineX() });
    await js(`$("scroll").scrollLeft = 4000`);
    const midT = await timeAt(b.mid);
    await press("=", "Equal", 187, "=");
    await scaled(80);
    check("  with the playhead out of view it keeps the middle of the view", Math.abs(await timeAt(b.mid) - midT) * 80 < 3, { midT, now: await timeAt(b.mid) });

    // a ruler drag held by an edge scrolls on with the pointer still, and seeks on; it ends on release and on window blur
    await js(`$("scroll").scrollLeft = 0`);
    b = await box();
    const down = (x: number) => page("Input.dispatchMouseEvent", { type: "mousePressed", x, y: b.y, button: "left", buttons: 1, clickCount: 1 });
    const to = (x: number) => page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: b.y, button: "left", buttons: 1 });
    const up = (x: number) => page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: b.y, button: "left", clickCount: 1 });
    const scrollLeft = () => js(`$("scroll").scrollLeft`) as Promise<number>;
    /** the scroll after a few frames: unchanged when no drag runs on */
    const settledScroll = async () => { const a = await scrollLeft(); await js(`new Promise(function (ok) { var n = 0; (function f() { if (++n > 6) ok(true); else requestAnimationFrame(f); })(); })`); return [a, await scrollLeft()]; };
    await js(`(function(){var i=document.createElement("input"); i.id="typing"; i.style.cssText="position:fixed;left:0;top:0;width:1px"; document.body.appendChild(i); i.focus(); window.__left = false; i.onblur = function () { window.__left = true; };})()`);
    await down(b.right - 200); await to(b.right - 4);
    const ran = await untilPage("edge scroll", `$("scroll").scrollLeft > 600`);
    const atEdge = await js(`({ t: parseFloat($("time").textContent), scroll: $("scroll").scrollLeft, selected: getSelection().toString() })`);
    check("a ruler drag held still by the right edge scrolls on and keeps seeking, selecting no text", ran && atEdge.t > (b.right - b.left + 500) / 80 && atEdge.selected === "", atEdge);
    check("  the pressed ruler gives the timeline the focus, with no focus ring: a field being typed in is left, and so saves", await js(`window.__left && document.activeElement.id === "scroll" && !$("scroll").matches(":focus-visible")`), await js(`[window.__left, document.activeElement.id, $("scroll").matches(":focus-visible")]`));
    await js(`$("typing").remove()`);
    await up(b.right - 4);
    let [s0, s1] = await settledScroll();
    const released = await nowT();
    await to(b.left + 300);
    check("  the release ends it: no more scrolling, and a move seeks nothing", s0 === s1 && await nowT() === released, { s0, s1, released, now: await nowT() });
    await down(b.left + 300); await to(b.left + 4);
    check("  held by the left edge it scrolls back", await untilPage("back to the start", `$("scroll").scrollLeft === 0 && parseFloat($("time").textContent) < 0.1`), await js(`[$("scroll").scrollLeft, $("time").textContent]`));
    await up(b.left + 4);
    await down(b.right - 200); await to(b.right - 4);
    await untilPage("edge scroll", `$("scroll").scrollLeft > 100`);
    await js(`window.dispatchEvent(new Event("blur"))`);
    [s0, s1] = await settledScroll();
    const blurred = await nowT();
    await to(b.left + 300);
    check("  the window losing focus ends it too", s0 === s1 && s0 > 0 && await nowT() === blurred, { s0, s1, blurred, now: await nowT() });
    await up(b.left + 300);

    // Play: the view turns with a playhead that leaves it, and stays where a person scrolled it to
    const headAt = `($("ph").getBoundingClientRect().left - $("scroll").getBoundingClientRect().left)`;
    const headInView = `(${headAt} > 156 && ${headAt} < $("scroll").clientWidth)`;
    await js(`$("scroll").scrollLeft = 40 * 80 - 600`);
    await seekTo(40);
    await js(`document.activeElement.blur()`);
    await press("o", "KeyO", 79, "o");
    await js(`$("scroll").scrollLeft = 0`);
    b = await box();
    const edgeT = await timeAt(b.right);
    /** Play from half a second before the right edge, recording the scroll positions it goes through; reduced: under prefers-reduced-motion */
    const followPlay = async (reduced: boolean) => {
      await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }] });
      await js(`$("scroll").scrollLeft = 0`);
      await seekTo(edgeT - 0.5);
      // the turn's frames are clocked 20 ms apart, so how many positions it passes does not depend on how fast the machine draws
      await js(`(function () { var raf = window.requestAnimationFrame, at = new WeakMap(); window.__raf = raf; window.requestAnimationFrame = function (f) { if (!at.has(f)) at.set(f, performance.now()); return raf.call(window, function () { var n = at.get(f) + 20; at.set(f, n); f(n); }); }; })(); 1`);
      await js(`document.activeElement.blur(); window.__sl = []; $("scroll").addEventListener("scroll", window.__slf = function () { window.__sl.push($("scroll").scrollLeft); })`);
      await SPACE();
      const turned = await untilPage("view turned", `$("video").style.display !== "none" && $("scroll").scrollLeft > 800 && ${headInView} && ${headAt} < 500`, 120_000);
      // a scroll event arrives at the page's next frame, after the new position can already be read: the record is read two real frames later
      const steps = await js(`new Promise(function (ok) { window.requestAnimationFrame = window.__raf; requestAnimationFrame(function () { requestAnimationFrame(function () { $("scroll").removeEventListener("scroll", window.__slf); ok(window.__sl); }); }); })`) as number[];
      return { turned, steps: [...new Set(steps)] };
    };
    const smooth = await followPlay(false);
    check("Play follows a playhead past the right edge: the view turns so it is near the left, moving there in steps", smooth.turned && smooth.steps.length > 2, smooth);
    // scrolled by hand (real wheel input, which may meet the turn still moving) ahead of the playhead, then behind it: the view stays while the Play goes on
    for (const [where, deltaX, gone] of [["past", 6000, `${headAt} < 0`], ["before", -20000, `${headAt} > $("scroll").clientWidth`]] as const) {
      b = await box();
      await page("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.mid, y: b.lane, deltaX, deltaY: 0 });
      const scrolled = await untilPage("scrolled by hand", gone);
      await untilPage("the scroll at rest", `new Promise(function (ok) { var a = $("scroll").scrollLeft, n = 0; (function f() { if (++n > 6) ok($("scroll").scrollLeft === a); else requestAnimationFrame(f); })(); })`);
      const left = await scrollLeft(), from = await nowT();
      const went = await untilPage("play goes on", `parseFloat($("time").textContent) > ${from + 1}`);
      check(`  scrolled by hand ${where} the playhead, the view stays while it plays on`, scrolled && went && await scrollLeft() === left, { left, now: await scrollLeft(), t: await nowT() });
    }
    await press("k", "KeyK", 75, "k");
    await untilPage("stopped", `$("video").style.display === "none"`);
    // backwards too: J from just inside the left edge turns the view back
    await js(`$("scroll").scrollLeft = 1600`);
    b = await box();
    await seekTo(await timeAt(b.left + 20));
    await js(`document.activeElement.blur()`);
    await press("j", "KeyJ", 74, "j");
    check("  J past the left edge turns the view back, the playhead near the right", await untilPage("turned back", `$("scroll").scrollLeft < 1000 && ${headInView} && ${headAt} > $("scroll").clientWidth / 2`), await js(`[$("scroll").scrollLeft, ${headAt}]`));
    await press("k", "KeyK", 75, "k");
    await untilPage("stopped", `$("play").textContent === ${JSON.stringify(t("play"))}`);
    const jumped = await followPlay(true);
    check("  under prefers-reduced-motion it jumps there in one step", jumped.turned && jumped.steps.filter((x) => x > 0).length === 1, jumped);
    await press("k", "KeyK", 75, "k");
    await untilPage("stopped", `$("video").style.display === "none"`);
    await page("Emulation.setEmulatedMedia", { features: [] });
    await reload(); // drops the out mark
    await untilPage("reloaded", atRev(load().revision));
    await zoomTo(zoom0);
    await js(`document.activeElement.blur()`);
  }

  console.log("not_prepared");
  const fake = fakePath(join(tmp, "fake-uv")), holdFile = join(tmp, "helper-hold");
  // the helper starts only once `holdFile` is gone (a row creates it to look at the page while the helper has not reported a frame)
  writeFake(fake, `#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
while (existsSync(${JSON.stringify(holdFile)})) await new Promise((r) => setTimeout(r, 20));
const job = JSON.parse(process.argv.at(-1));
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 1 }));
`);
  process.env.AGENTCUT_UV = fake;
  await applyLatest(dir, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 1, id: "rb1" }, { op: "remove_background", id: "rb1" }]);
  check("viewer shows not_prepared with its hint and a Prepare action", await untilPage("not_prepared", `$("vstat").textContent.indexOf("not prepared") >= 0 && $("vstat").textContent.indexOf("render_status") > 0 && $("prepare").style.display === ""`),
    await js(`[$("vstat").textContent, $("prepare") && $("prepare").style.display]`));
  check("  the status line says the preview needs Prepare, with its own Prepare action", await untilPage("status needs prepare", `!!document.querySelector('#wstatus [data-state="needs-prepare"]') && !!$("st-prepare")`), await js(`$("wstatus").textContent`));
  await viewport(700); await js(`window.beforeReload = 1; location.reload()`);
  await untilPage("not prepared after a reload", `window.beforeReload === undefined && $("vstat").textContent.indexOf("not prepared") >= 0 && $("prepare").style.display === ""`);
  const np = await js(`(function(){
    var shown = [].filter.call(document.querySelectorAll("#viewer img"), function (i) { return i.offsetWidth > 0; }), tm = $("time").getBoundingClientRect(), st = $("vstat").getBoundingClientRect(), v = $("viewer").getBoundingClientRect();
    return { imgs: shown.map(function (i) { return i.complete && i.naturalWidth > 0; }), timeH: tm.height, lineH: parseFloat(getComputedStyle($("time")).fontSize) * 1.35, statShown: st.height > 0 && st.left >= v.left && st.right <= v.right, text: $("vstat").textContent };
  })()`);
  check("a viewer with no frame (not prepared, page just loaded) shows no broken image, the state text inside the viewer, and the time on one line",
    np.imgs.every((ok: boolean) => ok) && np.statShown && np.text.includes("render_status") && np.timeH < np.lineH * 1.5, np);
  await viewport(1440);
  await click("#prepare");
  check("Prepare runs the job, the matte lands and the frame returns", await untilPage("prepared", `$("prepare").style.display === "none" && $("vstat").textContent.indexOf("ms/frame") > 0`, 30_000),
    await js(`[$("vstat").textContent, $("msg").textContent]`));
  // a prepare with nothing left to compute settles before its POST response: hold the response until the SSE "job" event is in
  await js(`(function(){
    var f = window.fetch, got = false;
    window.__es[0].addEventListener("job", function (e) { var j = JSON.parse(e.data); if (j.kind === "prepare" && j.status !== "running") got = true; });
    window.fetch = function (u) {
      var r = f.apply(this, arguments);
      if (String(u) !== "/api/prepare") return r;
      return r.then(function (res) { return new Promise(function (ok) { var n = 0; (function w() { if (got || ++n > 100) { window.fetch = f; ok(res); } else setTimeout(w, 50); })(); }); });
    };
    $("prepare").style.display = "";
  })()`);
  await click("#prepare");
  check("Prepare with nothing to compute is not stuck when its job event beats the POST response",
    await untilPage("prepare reset", `$("prepare").style.display === "none" && !__off("prepare") && $("prepare").textContent === "Prepare"`, 10_000),
    await js(`[$("prepare").style.display, __off("prepare"), $("prepare").textContent, $("msg").textContent]`));
  // a missing model is downloaded only after a click in the dialog: Escape and Cancel send nothing, Confirm sends one request with the flag
  console.log("download consent");
  await js(`(function(){
    var f = window.fetch; window.prepBodies = [];
    window.fetch = function (u, o) { if (String(u) === "/api/prepare") window.prepBodies.push(JSON.parse(o.body)); else window.otherUrls.push(String(u)); return f.apply(this, arguments); };
    window.otherUrls = [];
  })()`);
  await applyLatest(dir, [{ op: "add_clip", track: "main", src: join(media, "a.mp4"), duration: 1, id: "rb2" }, { op: "remove_background", id: "rb2", model: "u2net_human_seg" }]);
  const ask = async () => {
    // a click is by coordinates: when the page redraws after an edit (it notices a project change by polling, then refetches the frame) the button may not be
    // where it was read, and the click sends nothing. Such a click is repeated; one that sent a request and got no dialog still fails.
    const sent = (await js(`window.prepBodies.length`)) as number;
    for (let i = 0; i < 5; i++) {
      await js(`$("prepare").style.display = ""`);
      await click("#prepare");
      if (await untilPage("a prepare request or the dialog", `$("consent").open || window.prepBodies.length > ${sent}`, 2000)) break;
    }
    return untilPage("consent dialog", `$("consent").open`);
  };
  const bodies = () => js(`window.prepBodies`);
  check("Prepare with a missing model opens the dialog naming the model and its size, focus on the confirm button", await ask()
    && (await js(`$("clist").textContent`)).includes("u2net_human_seg (~176 MB)") && (await js(`document.activeElement.id`)) === "cgo", await js(`[$("consent") && $("consent").open, $("clist") && $("clist").textContent, document.activeElement.id]`));
  check("  the first request carried no flag", JSON.stringify(await bodies()) === "[{}]", await bodies());
  await page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  // the dialog answers the refusal: the person who says no reads a note in the page's words, never the raw refusal (flags, the model's path), then or behind the next dialog
  const declined = `$("msg").className === "ok" && $("msg").textContent === "Nothing was downloaded. Prepare asks again."`;
  const msg = () => js(`[$("consent").open, $("msg").className, $("msg").textContent, $("prepare").textContent]`);
  check("Escape closes the dialog and says only that nothing was downloaded", await untilPage("escaped", `!$("consent").open && ${declined} && !__off("prepare") && $("prepare").textContent === "Prepare"`), await msg());
  check("  no error stands behind the dialog when it opens again", await ask() && (await js(`$("msg").className`)) !== "err", await msg());
  check("Cancel closes the dialog the same way", (await click("#cno"), await untilPage("cancelled", `!$("consent").open && ${declined} && !__off("prepare")`)), await msg());
  await sleep(500);
  check("neither Escape nor Cancel sent a second request", JSON.stringify(await bodies()) === "[{},{}]", await bodies());
  check("a new dialog is not remembered: it opens again and the flag is still unset", await ask() && JSON.stringify(await bodies()) === "[{},{},{}]", await bodies());
  await js(`window.otherUrls = []; [{ key: "z", ctrlKey: true }, { key: "z", metaKey: true }, { key: " " }].forEach(function (k) { document.body.dispatchEvent(new KeyboardEvent("keydown", Object.assign({ bubbles: true }, k))); })`);
  await sleep(300);
  check("while the dialog is open, the page's shortcuts (undo, play) do nothing", (await js(`window.otherUrls`)).length === 0 && await js(`$("consent").open`), await js(`window.otherUrls`));
  { // Confirm reaches the model download: stubbed (no network), a small body under a temporarily patched pin; its second chunk is held until the button shows the download
    const { MATTE_PINS } = await import("../src/model.ts"), { createHash } = await import("node:crypto");
    const pin = MATTE_PINS.u2net_human_seg, pinned = { ...pin }, body = Buffer.from("not a real model: a small body for the consent row");
    const realFetch = globalThis.fetch, asked: string[] = [];
    let release = () => {};
    const released = new Promise<void>((r) => { release = r; });
    Object.assign(pin, { sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length });
    globalThis.fetch = (async (u: any, init?: any) => {
      if (String(u) !== pinned.url) return realFetch(u, init);
      asked.push(String(u));
      return new Response(new ReadableStream({ async start(c) { c.enqueue(body.subarray(0, 20)); await released; c.enqueue(body.subarray(20)); c.close(); } }));
    }) as typeof fetch;
    writeFileSync(holdFile, "1"); // the helper waits, so the page is looked at between the end of the download and the helper's first frame
    try {
      await click("#cgo");
      check("while the model downloads, the Prepare button reads 'Downloading <model> <done>/<total> MB'", await untilPage("download text", `/^Downloading u2net_human_seg [0-9.]+\\/[0-9.]+ MB$/.test($("prepare").textContent)`), await js(`$("prepare").textContent`));
      release();
      check("once the download has ended and the helper has not reported a frame, the button no longer reads Downloading", await untilPage("download text gone", `$("prepare").textContent.indexOf("Downloading") !== 0 && __off("prepare")`), await js(`$("prepare").textContent`));
      rmSync(holdFile, { force: true });
      check("Confirm sends exactly one request naming the model the dialog showed, the model is fetched once from its pinned URL, and the prepare completes",
        await untilPage("confirmed", `$("prepare").style.display === "none" && !$("consent").open`, 30_000) && JSON.stringify(await bodies()) === '[{},{},{},{"allow_download":["u2net_human_seg"]}]' && asked.join() === pinned.url, { bodies: await bodies(), asked });
    } finally { release(); rmSync(holdFile, { force: true }); globalThis.fetch = realFetch; Object.assign(pin, pinned); }
  }
  // Colour tab, "Look like clip": picking the reference applies match_color and the page says how far to trust it
  console.log("inspector, match colour");
  {
    const mDir = join(tmp, "match");
    api.create(mDir, { preset: "square" });
    for (const [name, vf] of [["ref", "eq=saturation=0.5"], ["dim", "eq=saturation=0.5:brightness=-0.15"]]) ff("-f", "lavfi", "-i", "smptehdbars=size=320x240:rate=24:duration=2", "-vf", vf, "-pix_fmt", "yuv420p", join(media, `match-${name}.mp4`));
    await applyLatest(mDir, ["ref", "dim"].map((id) => ({ op: "add_clip", track: "main", src: join(media, `match-${id}.mp4`), id })));
    const mui = await startUi(mDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.navigate", { url: mui.url }, sid);
      const clip = `[].filter.call(document.querySelectorAll(".clip"), function (n) { return n.dataset.id === "dim"; })[0]`;
      await onUntil(`!!${clip}`);
      const b = await on(`(function(){var r=${clip}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: b.x, y: b.y, button: "left", clickCount: 1 }, sid);
      await onUntil(`!!document.getElementById("itab-color")`);
      await on(`document.getElementById("itab-color").click()`);
      const prop = `[].filter.call(document.querySelectorAll(".prop"), function (p) { return p.textContent.indexOf("Look like clip") === 0; })[0]`;
      await onUntil(`!!${prop}`);
      await on(`${prop}.querySelector('[role="combobox"], button').click()`);
      const opt = `[].filter.call(document.querySelectorAll('[role="option"]'), function (o) { return o.getClientRects().length && o.textContent.trim() === "ref"; })[0]`;
      await onUntil(`!!${opt}`);
      await on(`${opt}.click()`);
      const said = await onUntil(`/Colour matched|Low confidence/.test(document.getElementById("msg").textContent)`, 60_000);
      const set = JSON.parse(readFileSync(join(mDir, "project.json"), "utf8")).tracks[0].clips[1].color;
      check("picking a clip under Look like clip brightens the dim one and says how far to trust it", said && set?.exposure > 0.1, { set, msg: await on(`document.getElementById("msg").textContent`) });
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      mui.server.closeAllConnections?.();
      await new Promise((ok) => mui.server.close(ok));
    }
  }
  // Colour tab, "Pick areas to compare": both pictures side by side as match_color measures them, a box on each, one match_color with regions and moments.
  // Synthetic pictures: the same orange object under dimmer, bluer light on a bright beige ground, against a dark blue ground in the reference
  console.log("inspector, match colour on picked areas");
  {
    const mDir = join(tmp, "areas");
    api.create(mDir, { preset: "square" });
    const thing = (x: number, w: number, when = "1") => [["0xe08a48", 120], ["0xc86428", 160], ["0x9c4a1c", 200]].map(([c, y]) => `drawbox=x=${x}:y=${y}:w=${w}:h=40:color=${c}:t=fill:enable='${when}'`).join(",");
    ff("-f", "lavfi", "-i", "color=c=0x203a70:size=640x360:rate=30:duration=2", "-vf", thing(240, 160) + ",drawbox=x=0:y=0:w=160:h=90:color=black:t=fill", "-pix_fmt", "yuv420p", join(media, "areas-ref.mp4"));
    // the object stands left for the first source second and right after it
    ff("-f", "lavfi", "-i", "color=c=0xd8d0b0:size=640x360:rate=30:duration=4", "-vf", `${thing(200, 100, "lt(t,1)")},${thing(440, 100, "gte(t,1)")},colorchannelmixer=rr=0.62:gg=0.68:bb=0.85`, "-pix_fmt", "yuv420p", join(media, "areas-shot.mp4"));
    await applyLatest(mDir, [
      { op: "add_clip", track: "main", src: join(media, "areas-ref.mp4"), id: "ref" },
      { op: "add_clip", track: "main", src: join(media, "areas-shot.mp4"), id: "shot", speed: 2, duration: 2 },
      { op: "update_clip", id: "shot", set: { crop: { left: 0.25 }, scale: 0.6, rotation: 20 } },
    ]);
    const file = () => JSON.parse(readFileSync(join(mDir, "project.json"), "utf8"));
    const grade = () => clipIn(file(), "shot").color;
    /** the object's Delta E between the two clips as the renderer reads them (the middle of the box fx, fy of each clip's own picture) */
    const apart = async () => {
      const lab = async (id: string, t: number, fx: number) => {
        const img = await loadImage(await api.matchPicture(mDir, { id, t, revision: file().revision })), cv = createCanvas(img.width, img.height), g = cv.getContext("2d");
        g.drawImage(img, 0, 0);
        const px = g.getImageData(Math.round((fx - 0.03) * img.width), Math.round(0.47 * img.height), Math.round(0.06 * img.width), Math.round(0.06 * img.height)).data;
        const lin = [0, 1, 2].map((c) => { let s = 0; for (let i = c; i < px.length; i += 4) s += toLinear(px[i] / 255); return s / (px.length / 4); });
        const f = (v: number) => (v > 216 / 24389 ? Math.cbrt(v) : (24389 / 27 * v + 16) / 116);
        const x = f((0.4124 * lin[0] + 0.3576 * lin[1] + 0.1805 * lin[2]) / 0.95047), y = f(0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]), z = f((0.0193 * lin[0] + 0.1192 * lin[1] + 0.9505 * lin[2]) / 1.08883);
        return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
      };
      const a = await lab("shot", 2.7, 0.6875), b = await lab("ref", 0, 0.5);
      return +Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]).toFixed(1);
    };
    const mui = await startUi(mDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (what: string, expr: string, ms = 15_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } console.log(`    (timed out waiting for ${what})`); return false; };
    const mouse = (type: string, x: number, y: number) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 }, sid);
    const tap = async (key: string, code: string, vk: number, mods = 0, text?: string) => {
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers: mods, ...(text ? { text } : {}) }, sid);
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers: mods }, sid);
    };
    const times = async (n: number, key: string, vk: number, mods = 0) => { for (let i = 0; i < n; i++) await tap(key, key, vk, mods); };
    const enter = () => tap("Enter", "Enter", 13, 0, "\r");
    const tabOn = async (cond: string) => { for (let i = 0; i < 80; i++) { await tap("Tab", "Tab", 9); if (await on(`(function(){var e=document.activeElement;return !!(${cond})})()`)) return true; } return false; };
    const pane = (side: "change" | "ref") => `document.querySelector('#match .mpane[data-side="${side}"]')`;
    const shownAt = (side: "change" | "ref") => on(`${pane(side)}.querySelector(".mmoment>span.mono").textContent`);
    const ready = `document.querySelectorAll("#match .mwrap:not(.old) img").length === 2 && [].every.call(document.querySelectorAll("#match .mwrap img"), function (i) { return i.complete && i.naturalWidth; })`;
    /** whether the shown picture of a pane is the orange object at (fx, fy) */
    const orange = (side: "change" | "ref", fx: number) => on(`(function(){var i=${pane(side)}.querySelector("img"),c=document.createElement("canvas");c.width=i.naturalWidth;c.height=i.naturalHeight;var g=c.getContext("2d");g.drawImage(i,0,0);var p=g.getImageData(Math.round(${fx}*c.width),Math.round(0.5*c.height),1,1).data;return p[0]>p[2]+30})()`);
    const drag = async (side: "change" | "ref", x0: number, y0: number, x1: number, y1: number) => {
      await on(`${pane(side)}.querySelector(".mwrap").scrollIntoView({ block: "center" })`);
      const r = await on(`(function(){var r=${pane(side)}.querySelector(".mwrap").getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height}})()`);
      await mouse("mousePressed", r.l + x0 * r.w, r.t + y0 * r.h);
      await mouse("mouseMoved", r.l + x1 * r.w, r.t + y1 * r.h);
      await mouse("mouseReleased", r.l + x1 * r.w, r.t + y1 * r.h);
    };
    /** the box as drawn, in fractions of the picture's own box on screen */
    const boxOf = (side: "change" | "ref") => on(`(function(){var w=${pane(side)}.querySelector(".mwrap").getBoundingClientRect(),b=${pane(side)}.querySelector(".mbox").getBoundingClientRect();return [(b.left-w.left)/w.width,(b.top-w.top)/w.height,b.width/w.width,b.height/w.height]})()`) as Promise<number[]>;
    const sent = () => on(`window.__sent`) as Promise<any[]>;
    const region = (r: string[]) => r.map((v) => parseFloat(v) / 100);
    const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 0.012);
    const applyOn = `!!document.getElementById("mapply") && !document.getElementById("mapply").disabled && document.getElementById("mapply").getAttribute("aria-disabled") !== "true"`;
    const answer = `(document.getElementById("manswer") || {}).textContent || ""`;
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.bringToFront", {}, sid);
      await cdp("Page.navigate", { url: mui.url }, sid);
      const clip = `[].filter.call(document.querySelectorAll(".clip"), function (n) { return n.dataset.id === "shot"; })[0]`;
      await onUntil("the timeline", `!!${clip}`);
      await on(`window.__sent = []; var real = window.fetch; window.fetch = function (u, o) { var me = this, args = arguments; if (u !== "/api/ops") return real.apply(me, args); window.__sent.push(JSON.parse(o.body)); return Promise.resolve(window.__hold).then(function () { return real.apply(me, args); }); }; true`);
      const b = await on(`(function(){var r=${clip}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      for (const type of ["mousePressed", "mouseReleased"]) await mouse(type, b.x, b.y);
      await onUntil("the colour tab", `!!document.getElementById("itab-color")`);
      await on(`document.getElementById("itab-color").click()`);
      await onUntil("the button", `!!document.getElementById("matchparts")`);
      const seen = () => onUntil("the page at the file's revision", `document.getElementById("rev").textContent.indexOf("rev ${file().revision} ") === 0`);
      const open = async () => { await seen(); await on(`document.getElementById("matchparts").click()`); return onUntil("both pictures", ready); };
      const shut = () => onUntil("closed", `!document.querySelector("#match .mpane")`);
      check("the button opens the picker with both clips' pictures, the one to change and the reference named", await open()
        && await on(`${pane("change")}.textContent.indexOf(${JSON.stringify(t("mpChange", "shot"))}) === 0 && ${pane("ref")}.textContent.indexOf(${JSON.stringify(t("mpRef", "ref"))}) === 0`));
      check("  a clip's picture is its own after the crop, not the canvas's scaled and rotated one", await on(`(function(){var i=${pane("change")}.querySelector("img");return i.naturalWidth+"x"+i.naturalHeight})()`) === "640x480");
      check("  nothing can be applied before both boxes are chosen", !(await on(applyOn)));
      for (const height of [600, 420]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height, deviceScaleFactor: 1, mobile: false }, sid);
        check(`  in a window ${height} px high the match dialog cuts nothing off: Apply is in view`, await onUntil("uncut", uncut("match"), 5_000), await on(`[document.getElementById("mapply").getBoundingClientRect().bottom, document.getElementById("match").getBoundingClientRect().bottom]`));
      }
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      // speed 2: the clip's second 1.0 (the middle, the playhead being outside it) is source second 2, where the object stands right
      check("  the picture shown is the moment's at the clip's speed", await shownAt("change") === t("mpAt", "3.00") && await orange("change", 0.6875) && !(await orange("change", 0.19)), await shownAt("change"));
      await on(`${pane("change")}.querySelector('[role="slider"]').focus()`);
      await tap("Home", "Home", 36);
      await onUntil("the first moment", `${ready} && ${pane("change")}.querySelector(".mmoment>span.mono").textContent === ${JSON.stringify(t("mpAt", "2.00"))}`);
      check("  and another moment chosen on its slider shows that moment", await orange("change", 0.19) && !(await orange("change", 0.6875)));
      await times(21, "ArrowRight", 39);
      await onUntil("0.7 s in", `${ready} && ${pane("change")}.querySelector(".mmoment>span.mono").textContent === ${JSON.stringify(t("mpAt", "2.70"))}`);
      check("  0.7 s into the clip is source second 1.4: the object is right", await orange("change", 0.6875) && !(await orange("change", 0.19)), await shownAt("change"));
      await drag("change", 0.62, 0.38, 0.75, 0.62);
      check("  one box alone does not allow applying", !(await on(applyOn)));
      await drag("ref", 0.42, 0.38, 0.58, 0.62);
      const drawn = [await boxOf("change"), await boxOf("ref")];
      check("  a box dragged on each picture stands where it was dragged", near(drawn[0], [0.62, 0.38, 0.13, 0.24]) && near(drawn[1], [0.42, 0.38, 0.16, 0.24]) && await on(applyOn), drawn);
      const before = await apart(), rev = file().revision;
      await on(`window.__hold = new Promise(function (ok) { window.__release = ok; }); document.getElementById("mapply").click()`);
      await onUntil("the match on its way", `window.__sent.length === 1`);
      await on(`document.getElementById("mclose").click()`);
      await tap("Escape", "Escape", 27);
      await tap("Escape", "Escape", 27);
      check("while a match is on its way the picker stays open: closing would not stop it", await on(`!!document.querySelector("#match[open] .mpane")`), await on(`(document.querySelector("#match") || {}).outerHTML`));
      await on(`window.__hold = null; window.__release()`);
      await onUntil("the answer", `!!document.getElementById("manswer")`, 90_000);
      const op = (await sent())[0];
      check("by mouse: one match_color goes out with the regions the boxes show, the shown moments and the revision the pictures were read at", !!op && op.ops.length === 1 && op.revision === rev && op.ops[0].op === "match_color" && op.ops[0].id === "shot" && op.ops[0].to === "ref"
        && near(region(op.ops[0].region), drawn[0]) && near(region(op.ops[0].to_region), drawn[1]) && op.ops[0].times.join() === "2.7" && op.ops[0].to_times.join() === "0", { op, drawn });
      const after = await apart();
      check("  it is applied, and the answer says it was matched on the chosen areas", grade()?.exposure > 0.1 && (await on(answer)).indexOf(t("matchPartsOk")) >= 0, { grade: grade(), answer: await on(answer) });
      await undoLatest(mDir);
      check("  one undo takes it back", grade() === undefined, grade());
      await applyLatest(mDir, [{ op: "match_color", id: "shot", to: "ref" }]);
      const whole = await apart();
      await undoLatest(mDir);
      console.log(`    synthetic pictures, Delta E of the object between the clips: before ${before}, after the whole-picture match ${whole}, after the region match ${after}`);
      check("  and the object ends close to the reference's, where the whole-picture match takes it further away", after < 6 && whole > before && after < before / 2, { before, whole, after });

      // keyboard alone, from the button on: open, choose both boxes with arrows, apply
      await on(`document.getElementById("mclose").click()`);
      await shut();
      await onUntil("the page at the undone state", `!document.querySelector("#match .mpane")`);
      await seen();
      await on(`window.__sent = []; document.activeElement.blur()`);
      check("by keyboard: Tab reaches the button and Enter opens the picker", await tabOn(`e.id === "matchparts"`) && (await enter(), await onUntil("both pictures", ready)));
      await tabOn(`e.closest('.mpane[data-side="change"] [role="slider"]')`);
      await tap("Home", "Home", 36);
      await onUntil("the first moment", `${ready} && ${pane("change")}.querySelector(".mmoment>span.mono").textContent === ${JSON.stringify(t("mpAt", "2.00"))}`);
      await on(`document.querySelector('#match .mpane[data-side="change"] [role="slider"]').blur()`);
      check("  Tab reaches the picture to change", await tabOn(`e.matches('.mpane[data-side="change"] .mwrap')`));
      await times(3, "ArrowLeft", 37, 8);
      await times(5, "ArrowLeft", 37);
      check("  arrows move the box and Shift+arrows resize it", near(await boxOf("change"), [0.1, 0.35, 0.15, 0.3]), await boxOf("change"));
      check("  and Tab reaches the reference's", await tabOn(`e.matches('.mpane[data-side="ref"] .mwrap')`));
      await times(2, "ArrowLeft", 37, 8);
      await tap("ArrowRight", "ArrowRight", 39);
      const keyed = [await boxOf("change"), await boxOf("ref")];
      check("  Tab reaches Apply and Enter runs it", await tabOn(`e.id === "mapply"`) && (await enter(), await onUntil("the answer", `!!document.getElementById("manswer")`, 90_000)));
      const kop = (await sent())[0];
      check("  the op names the boxes and moments shown", !!kop && near(region(kop.ops[0].region), keyed[0]) && near(region(kop.ops[0].to_region), keyed[1]) && kop.ops[0].times.join() === "2" && grade()?.exposure > 0.1, { kop, keyed, grade: grade() });
      const matched = JSON.stringify(grade());
      await onUntil("the changed picture", `${ready} && ${applyOn}`);
      await on(`document.getElementById("mapply").click()`);
      check("  applying again from the redrawn picture says nothing changed, in the page's words", await onUntil("the second answer", `(${answer}).indexOf(${JSON.stringify(t("matchPartsNone"))}) >= 0`, 90_000) && JSON.stringify(grade()) === matched, await on(answer));
      await on(`document.getElementById("mclose").click()`);
      await shut();
      await undoLatest(mDir, 2); // the second apply wrote no change, and is an entry of its own like any write

      // cancel changes nothing
      await on(`window.__sent = []`);
      await open();
      await drag("change", 0.62, 0.38, 0.75, 0.62);
      await drag("ref", 0.42, 0.38, 0.58, 0.62);
      const kept = file().revision;
      await tap("Escape", "Escape", 27);
      check("closing the picker with boxes chosen changes nothing", await shut() && file().revision === kept && (await sent()).length === 0 && grade() === undefined);

      // a clip changed while the picker is open: nothing is applied to a picture the person did not see
      await open();
      await drag("change", 0.62, 0.38, 0.75, 0.62);
      await drag("ref", 0.42, 0.38, 0.58, 0.62);
      const src = await on(`${pane("change")}.querySelector("img").src`);
      await applyLatest(mDir, [{ op: "update_clip", id: "shot", set: { color: { saturation: 0.5 } } }]);
      check("a clip changed while the picker is open: it says so and applying is off", await onUntil("the notice", `!!document.getElementById("mstale")`) && !(await on(applyOn)) && (await sent()).length === 0 && grade().exposure === undefined);
      const boxes = [await boxOf("change"), await boxOf("ref")];
      await on(`document.getElementById("mreload").click()`);
      check("  showing the current pictures redraws them with the boxes kept, and applying is on again", await onUntil("new pictures", `!document.getElementById("mstale") && ${ready} && ${pane("change")}.querySelector("img").src !== ${JSON.stringify(src)}`) && await on(applyOn)
        && near(await boxOf("change"), boxes[0]) && near(await boxOf("ref"), boxes[1]));

      // a refusal: its reason in the page's words, the boxes kept to be corrected
      await drag("ref", 0.02, 0.02, 0.22, 0.22);
      const dark = [await boxOf("change"), await boxOf("ref")], at = file().revision;
      await on(`document.getElementById("mapply").click()`);
      check("a box on a black part is refused in plain words", await onUntil("the refusal", `(${answer}).indexOf(${JSON.stringify(t("matchWhy_dark", "ref"))}) >= 0`, 90_000), await on(answer));
      check("  with the picker open, both boxes where they were and nothing changed", near(await boxOf("change"), dark[0]) && near(await boxOf("ref"), dark[1]) && file().revision === at && await on(applyOn));
      await applyLatest(mDir, [{ op: "update_track", id: "main", set: { locked: true } }]);
      await onUntil("the notice", `!!document.getElementById("mstale")`);
      await on(`document.getElementById("mreload").click()`);
      await drag("ref", 0.42, 0.38, 0.58, 0.62);
      await onUntil("apply on", applyOn);
      const locked = file().revision;
      await on(`document.getElementById("mapply").click()`);
      check("a locked track is refused as for the other colour controls", await onUntil("the refusal", `(${answer}).indexOf("[locked]") >= 0`, 90_000) && file().revision === locked, await on(answer));

      // a clip that starts between two four-decimal times: its first moment is asked for inside it
      await on(`document.getElementById("mclose").click()`);
      await shut();
      await applyLatest(mDir, [{ op: "update_track", id: "main", set: { locked: false } }, { op: "add_clip", track: "main", type: "gap", duration: 0.033333, index: 0 }]);
      await seen();
      await on(`document.getElementById("matchparts").click()`);
      await onUntil("the slider", `!!document.querySelector('#match .mpane[data-side="change"] [role="slider"]')`);
      await on(`${pane("change")}.querySelector('[role="slider"]').focus()`);
      await tap("Home", "Home", 36);
      check("a clip starting at 2.033333 s shows its first moment", await onUntil("its picture", `${ready} && ${pane("change")}.querySelector(".mmoment>span.mono").textContent === ${JSON.stringify(t("mpAt", "2.03"))}`) && !(await on(`!!document.querySelector("#match .merror")`)), await on(`document.querySelector("#match .mpanes").textContent`));
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      mui.server.closeAllConnections?.();
      await new Promise((ok) => mui.server.close(ok));
    }
  }
  // zooms (zoom.tsx): suggestions for a screen recording and zooms drawn by hand, on a second page over two projects: a typing recording and a still scene
  console.log("zoom dialog");
  {
    const screen = join(media, "screen-typing.mp4"), scene = join(media, "zoom-squares.mp4");
    await record(screen, "typing", 3, [1280, 720]);
    // a grey picture with a red square centred on (0.7, 0.3): nothing happens in it
    ff("-f", "lavfi", "-i", "color=c=0x808080:size=1280x720:rate=30:duration=8", "-vf", "drawbox=x=864:y=184:w=64:h=64:color=red:t=fill", "-pix_fmt", "yuv420p", scene);
    const zDir = join(tmp, "zoom"), nDir = join(tmp, "zoom-none");
    for (const [dir, src] of [[zDir, screen], [nDir, scene]]) { api.create(dir, { preset: "youtube" }); await applyLatest(dir, [{ op: "add_clip", track: "main", src, id: "shot" }]); }
    const load = (dir: string) => JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
    const zooms = (dir: string) => (clipIn(load(dir), "shot").keyframes?.zoom ?? []) as [number, number][];
    const zui = await startUi(zDir, { port: 0 }), nui = await startUi(nDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (what: string, expr: string, ms = 30_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } console.log(`    (timed out waiting for ${what})`); return false; };
    const mouse = (type: string, x: number, y: number) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 }, sid);
    const tap = async (key: string, code: string, vk: number, text?: string) => {
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) }, sid);
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk }, sid);
    };
    const enter = () => tap("Enter", "Enter", 13, "\r");
    const tabOn = async (cond: string) => { for (let i = 0; i < 120; i++) { await tap("Tab", "Tab", 9); if (await on(`(function(){var e=document.activeElement;return !!(${cond})})()`)) return true; } return false; };
    const enabled = (id: string) => `(function(){var e=document.getElementById("${id}");return !!e && !e.disabled && e.getAttribute("aria-disabled") !== "true"})()`;
    const click = (id: string) => on(`document.getElementById("${id}").click()`);
    const sent = () => on(`window.__sent`) as Promise<any[]>;
    const type = (id: string, value: string) => on(`(function(){var e=document.getElementById("${id}");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,"${value}");e.dispatchEvent(new Event("input",{bubbles:true}))})()`);
    const rows = `document.querySelectorAll("#zoomdlg .zmlist li").length`;
    const shown = `(function(){var i=document.querySelector("#zoomdlg .zmedit img");return !!i && i.complete && i.naturalWidth > 0})()`;
    const previewed = `(function(){var i=document.querySelector("#zoomdlg .zmpreview img");return !!i && i.complete && i.naturalWidth > 0})()`;
    const gone = `!document.querySelector("#zoomdlg .eform")`;
    const go = async (url: string, dir: string) => {
      await cdp("Page.navigate", { url }, sid);
      const clip = `[].filter.call(document.querySelectorAll(".clip"), function (n) { return n.dataset.id === "shot"; })[0]`;
      await onUntil("the timeline", `!!${clip} && document.getElementById("rev").textContent.indexOf("rev ${load(dir).revision} ") === 0`);
      await on(`window.__sent = []; var real = window.fetch; window.fetch = function (u, o) { if (u === "/api/ops") window.__sent.push(JSON.parse(o.body)); return real.apply(this, arguments); }; true`);
      const b = await on(`(function(){var r=${clip}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      for (const kind of ["mousePressed", "mouseReleased"]) await mouse(kind, b.x, b.y);
      await onUntil("the properties", `!!document.getElementById("itab-basic")`);
      await click("itab-basic");
      await onUntil("the button", `!!document.getElementById("zoombtn")`);
    };
    const seen = (dir: string) => onUntil("the page at the file's revision", `document.getElementById("rev").textContent.indexOf("rev ${load(dir).revision} ") === 0`);
    const open = async (dir: string) => { await seen(dir); await click("zoombtn"); return onUntil("the answer", `!!document.querySelector("#zoomdlg .zmlist li, #zmnone")`); };
    /** pictures of the open dialog at a desktop and a phone width, and whether anything in it is wider than it */
    const pictures = async (name: string) => {
      const fits: boolean[] = [];
      for (const [width, height] of [[1440, 900], [360, 780]]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sid);
        await onUntil("the dialog at " + width, `(function(){var i=document.querySelector("#zoomdlg img");return !i || i.complete && i.getBoundingClientRect().right <= innerWidth})()`);
        fits.push(!!(await on(`[].every.call(document.querySelectorAll("#zoomdlg .eform *"), function (n) { var r = n.getBoundingClientRect(); return !r.width || r.left >= -1 && r.right <= innerWidth + 1; })`)));
        const { data } = await cdp("Page.captureScreenshot", { format: "png" }, sid);
        writeFileSync(join(process.env.AGENTCUT_UI_SHOTS ?? tmp, `zoom-${name}-${width}.png`), Buffer.from(data, "base64"));
      }
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      return fits.every(Boolean);
    };
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.bringToFront", {}, sid);
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await go(zui.url, zDir);
      const before = readFileSync(join(zDir, "project.json"), "utf8");
      check("the button opens the suggestions: the typing, with its time, its reason and the clip's picture", await open(zDir) && await on(rows) === 1 && await on(`document.querySelector("#zoomdlg .zmrow").textContent.indexOf(${JSON.stringify(t("zmWhy_typing"))}) >= 0`) && await onUntil("the picture", shown), await on(`(document.getElementById("zoomdlg")||{}).textContent`));
      check("  asking changed nothing", readFileSync(join(zDir, "project.json"), "utf8") === before && (await sent()).length === 0);
      check("  at 1440 and 360 px everything stays inside the window", await pictures("en"));
      await type("zmend", "9.5");
      await click("zmlook");
      check("  a corrected end can be looked at before anything is applied", await onUntil("the preview", previewed) && (await sent()).length === 0 && readFileSync(join(zDir, "project.json"), "utf8") === before);
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 600, deviceScaleFactor: 1, mobile: false }, sid);
      // the wheel is what a person has: scrollIntoView would also move a box that hides its overflow
      const reached = `(function(){var b=document.getElementById("zmapply"),r=b.getBoundingClientRect(),d=document.getElementById("zoomdlg").getBoundingClientRect();return r.bottom<=d.bottom&&b.contains(document.elementFromPoint(r.left+r.width/2,r.bottom-2))})()`;
      const at = await on(`(function(){var r=document.getElementById("zoomdlg").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      check("  in a window 600 px high Apply is in view", await onUntil("Apply in view", reached, 5_000), await on(`[document.getElementById("zmapply").getBoundingClientRect().bottom, document.getElementById("zoomdlg").getBoundingClientRect().bottom]`));
      for (let i = 0; i < 5; i++) await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: 400 }, sid);
      check("  and stays there when the form is scrolled to its end", await onUntil("Apply in view", reached, 5_000), await on(`[document.getElementById("zmapply").getBoundingClientRect().bottom, document.getElementById("zoomdlg").getBoundingClientRect().bottom]`));
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await click("zmadd");
      check("  a zoom added by hand is a second row", await onUntil("two rows", `${rows} === 2`) && await on(`document.querySelectorAll("#zoomdlg .zmrow")[1].textContent.indexOf(${JSON.stringify(t("zmByHand"))}) >= 0`));
      await on(`document.querySelectorAll("#zoomdlg .zmkeep input")[1].click()`);
      check("  dropped, one zoom is left to apply", await onUntil("the count", `document.getElementById("zmapply").textContent === ${JSON.stringify(t("zmApply", 1))}`), await on(`document.getElementById("zmapply").textContent`));
      await click("zmclose");
      check("closing applies nothing", await onUntil("closed", gone) && (await sent()).length === 0 && readFileSync(join(zDir, "project.json"), "utf8") === before);
      await open(zDir);
      await onUntil("apply", enabled("zmapply"));
      await applyLatest(zDir, [{ op: "add_marker", t: 1, label: "elsewhere" }]);
      check("a project changed while open: nothing can be applied, and it says so", await onUntil("the notice", `!!document.getElementById("zmstale")`) && !(await on(enabled("zmapply"))) && !(await on(enabled("zmadd"))));
      await click("zmreload");
      check("  looking again reads the new state", await onUntil("the rows", `!document.getElementById("zmstale") && ${rows} === 1`) && await onUntil("apply", enabled("zmapply")));
      await type("zmend", "9.5");
      const rev = load(zDir).revision;
      await click("zmapply");
      await onUntil("applied", gone);
      const [op] = await sent();
      check("apply sends one batch with the corrected time at the revision that was read", (await sent()).length === 1 && op.revision === rev && op.ops.length === 1 && op.ops[0].op === "add_zoom" && op.ops[0].id === "shot" && op.ops[0].end === 9.5, op);
      check("  and the clip is zoomed until then", zooms(zDir).length === 4 && zooms(zDir)[3][0] === 9.5 && zooms(zDir)[1][1] > 1.2, zooms(zDir));
      await seen(zDir);
      await click("undo");
      check("  one undo takes it back", await until(() => zooms(zDir).length === 0, 15_000));
      await seen(zDir);
      await on(`document.activeElement.blur()`);
      check("by keyboard: Tab reaches the button and Enter opens the dialog", await tabOn(`e.id === "zoombtn"`) && (await enter(), await onUntil("the rows", `${rows} === 1`)));
      check("  Tab reaches the box, and arrows move it", await onUntil("the picture", shown) && await tabOn(`e.classList.contains("mwrap")`)
        && await (async () => { const at = `document.querySelector("#zoomdlg .mbox").style.left`, was = await on(at); await tap("ArrowLeft", "ArrowLeft", 37); return await on(at) !== was; })());
      check("  and Tab reaches Apply, which applies with Enter", await tabOn(`e.id === "zmapply"`) && (await enter(), await onUntil("applied", gone), await until(() => zooms(zDir).length === 4, 15_000)), zooms(zDir));
      await seen(zDir);
      await open(zDir);
      check("a clip already zoomed there: nothing more is suggested", await onUntil("none", `!!document.getElementById("zmnone")`));
      await click("zmclose");

      await go(nui.url, nDir);
      check("nothing happening: it says so and offers a zoom by hand", await open(nDir) && !!(await on(`!!document.getElementById("zmnone")`)) && !(await on(enabled("zmapply"))) && await on(enabled("zmadd")));
      await click("zmadd");
      await onUntil("the picture", shown);
      await on(`document.querySelector("#zoomdlg .mwrap").scrollIntoView({ block: "center" })`);
      const r = await on(`(function(){var r=document.querySelector("#zoomdlg .mwrap").getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height}})()`);
      await mouse("mousePressed", r.l + 0.6 * r.w, r.t + 0.2 * r.h);
      await mouse("mouseMoved", r.l + 0.8 * r.w, r.t + 0.4 * r.h);
      await mouse("mouseReleased", r.l + 0.8 * r.w, r.t + 0.4 * r.h);
      await type("zmstart", "1");
      await type("zmend", "6");
      await click("zmlook");
      const red = (fx: number) => on(`(function(){var i=document.querySelector("#zoomdlg .zmpreview img"),c=document.createElement("canvas");c.width=i.naturalWidth;c.height=i.naturalHeight;var g=c.getContext("2d");g.drawImage(i,0,0);var p=g.getImageData(Math.round(${fx}*c.width),Math.round(0.5*c.height),1,1).data;return p[0]>180&&p[1]<80})()`);
      check("a box drawn by hand: the preview shows that part filling the frame", await onUntil("the preview", previewed) && await red(0.5) && !(await red(0.9)));
      await click("zmapply");
      check("  and it is applied as drawn", await onUntil("applied", gone) && await until(() => zooms(nDir).length === 4 && zooms(nDir)[1][1] > 3, 15_000), zooms(nDir));

      await applyLatest(nDir, [{ op: "update_track", id: "main", set: { locked: true } }]);
      await open(nDir);
      await click("zmadd");
      await type("zmstart", "6.5");
      await type("zmend", "8");
      const locked = load(nDir).revision;
      await click("zmapply");
      check("a locked track is refused in the dialog as for other edits, and nothing is saved", await onUntil("the refusal", `(document.getElementById("zmproblem") || {}).textContent.indexOf("[locked]") >= 0`) && load(nDir).revision === locked, await on(`(document.getElementById("zoomdlg")||{}).textContent`));
      await click("zmclose");
      await applyLatest(nDir, [{ op: "update_track", id: "main", set: { locked: false } }]);

      // 92 frames: the clip ends between two hundredths of a second, and a zoom by hand offered up to its end must still be taken
      await applyLatest(nDir, [{ op: "set_keyframes", id: "shot", prop: "zoom", keyframes: null }, { op: "set_keyframes", id: "shot", prop: "focus_x", keyframes: null }, { op: "set_keyframes", id: "shot", prop: "focus_y", keyframes: null },
        { op: "update_clip", id: "shot", set: { duration: 92 / 30 } }]);
      await open(nDir);
      await click("zmadd");
      await click("zmlook");
      check("a zoom by hand up to a clip's uneven end can be looked at", await onUntil("the preview", previewed, 10_000), await on(`(document.getElementById("zmproblem") || {}).textContent`));
      await click("zmclose");

      await on(`localStorage.setItem("agentcut.lang", "vi")`);
      await go(nui.url, nDir);
      await open(nDir);
      check("in Vietnamese the dialog speaks Vietnamese", await on(`document.getElementById("zoomdlg").textContent.indexOf("Phóng vào một phần của hình") >= 0 && !!document.getElementById("zmnone") && document.getElementById("zmnone").textContent.indexOf("Không thấy chỗ nào") >= 0`));
      check("  and its empty answer stays inside the window too", await pictures("none-vi"));
      await click("zmclose");
      await applyLatest(zDir, [{ op: "set_keyframes", id: "shot", prop: "zoom", keyframes: null }, { op: "set_keyframes", id: "shot", prop: "focus_x", keyframes: null }, { op: "set_keyframes", id: "shot", prop: "focus_y", keyframes: null }]);
      await go(zui.url, zDir);
      await on(`localStorage.setItem("agentcut.lang", "vi")`); // the other server is another origin
      await go(zui.url, zDir);
      await open(zDir);
      await onUntil("the picture", shown);
      check("  and with a suggestion, its reason and buttons in Vietnamese", await on(`document.getElementById("zoomdlg").textContent.indexOf("đang gõ chữ ở đây") >= 0 && document.getElementById("zmapply").textContent === "Áp dụng (1)"`) && await pictures("vi"));
      await click("zmclose");
      await on(`localStorage.removeItem("agentcut.lang")`);
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      for (const ui of [zui, nui]) { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }
    }
  }
  // a timeline with no duration has no frame: the viewer asks the server for none. A second page, on a project with no clips, counts the /api/frame requests it makes.
  // Once a clip exists the same page must ask, which shows the count works.
  console.log("viewer, empty project");
  {
    const emptyDir = join(tmp, "empty");
    api.create(emptyDir, { preset: "square" });
    const empty = await startUi(emptyDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(function () {
        window.frameRequests = []; var f = window.fetch;
        window.fetch = function (u) { if (String(u).indexOf("/api/frame") === 0) window.frameRequests.push(String(u)); return f.apply(this, arguments); };
      })()` }, sid);
      await cdp("Page.navigate", { url: empty.url }, sid);
      const loaded = await onUntil(`document.getElementById("rev").textContent.indexOf("rev ") === 0 && document.getElementById("dur").textContent === "0.00 s"`);
      await sleep(500); // the viewer waits 60 ms before it asks
      check("an empty timeline: the viewer sends no frame request", loaded && await on(`window.frameRequests.length`) === 0 && await on(`document.getElementById("vstat").textContent`) === "", { loaded, requests: await on(`window.frameRequests`) });
      await applyLatest(emptyDir, [{ op: "import_media", path: join(media, "p.jpg") }]);
      check("  an asset imported into it shows its thumbnail in the media pool, though no frame will come to let the thumbnails go",
        await onUntil(`document.querySelectorAll("#mlist .asset img").length === 1 && document.querySelector("#mlist .asset img").naturalWidth > 0`) && await on(`window.frameRequests.length`) === 0,
        await on(`[].map.call(document.querySelectorAll("#mlist .asset img"), function (i) { return [i.getAttribute("src"), i.naturalWidth]; })`));
      await applyLatest(emptyDir, [{ op: "add_clip", track: "main", type: "color", color: "red", duration: 1 }]);
      check("  and once the project has a clip, the same page asks for a frame", await onUntil(`window.frameRequests.length > 0`), await on(`window.frameRequests`));
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      empty.server.closeAllConnections?.();
      await new Promise((ok) => empty.server.close(ok));
    }
  }
  // The editorial findings of the Review tab: a page of its own on a project whose cut jumps from dark to light. A finding shows its confidence, basis and what the
  // measure cannot tell, in both languages; its fix is one undo step at the reviewed revision; after another edit the button is disabled (stale), the list kept.
  console.log("review, editorial findings");
  {
    const edDir = join(tmp, "editorial"), dark = join(media, "ed-dark.mp4"), light = join(media, "ed-light.mp4");
    ff("-f", "lavfi", "-i", "color=c=0x303030:size=320x180:rate=30:duration=3", "-pix_fmt", "yuv420p", dark);
    ff("-f", "lavfi", "-i", "color=c=0xe0e0e0:size=320x180:rate=30:duration=3", "-pix_fmt", "yuv420p", light);
    api.create(edDir, { preset: "square" });
    await applyLatest(edDir, [{ op: "import_media", path: dark, id: "dk" }, { op: "import_media", path: light, id: "lt" }]);
    await applyLatest(edDir, [{ op: "add_clip", track: "main", asset: "dk", in: 0, duration: 2, id: "e1" }, { op: "add_clip", track: "main", asset: "lt", in: 0, duration: 2, id: "e2" }]);
    await api.moments.index(edDir);
    const ed = await startUi(edDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    const row = `document.querySelector('#findings li[data-type="continuity_light"]')`, doc = () => JSON.parse(readFileSync(join(edDir, "project.json"), "utf8"));
    const el = (id: string) => `document.getElementById("${id}")`;
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.navigate", { url: ed.url }, sid);
      await onUntil(`${el("rev")}.textContent.indexOf("rev ") === 0 && !!${el("tab-review")}`);
      await on(`${el("tab-review")}.click()`);
      await onUntil(`!!${el("runreview")}`);
      await on(`${el("runreview")}.click()`);
      const found = await onUntil(`!!${row}`);
      const text = (await on(`${row} && ${row}.textContent`)) as string;
      check("an editorial finding shows its confidence, its measure and what the measure cannot tell", found && /confidence \d+%/.test(text) && /jump/.test(text) && /Cannot tell: /.test(text) && /Apply: update_clip e2 color\.exposure/.test(text), text);
      await on(`document.querySelector('#lang [data-value="vi"]').click()`);
      const vi = await onUntil(`!!${row} && /độ tin cậy \\d+%/.test(${row}.textContent) && ${row}.textContent.indexOf("Không phân biệt được: ") >= 0 && ${row}.textContent.indexOf("Áp dụng: ") >= 0`);
      check("  in Vietnamese too", vi, await on(`${row} && ${row}.textContent`));
      await on(`document.querySelector('#lang [data-value="en"]').click()`);
      const rev0 = doc().revision;
      await on(`${row}.querySelector(".findfix").click()`);
      let applied = false;
      for (let i = 0; i < 100 && !applied; i++) { await sleep(100); const tl = doc(); applied = tl.revision === rev0 + 1 && tl.tracks.flatMap((x: any) => x.clips).find((c: any) => c.id === "e2")?.color?.exposure < 0; }
      check("  its fix applies as one revision with the exposure the finding named", applied, doc().revision);
      await onUntil(`!!${el("rerunreview")}`);
      await on(`${el("runreview")}.click()`);
      const gone = await onUntil(`!!${el("reviewfor")} && !${el("rerunreview")} && !${row}`);
      check("  the corrected cut reviews without it", gone, await on(`${el("reviewfor")}.textContent`));
      await applyLatest(edDir, [{ op: "update_clip", id: "e2", set: { color: { exposure: 0 } } }]);
      await onUntil(`!!${el("rerunreview")}`);
      await on(`${el("runreview")}.click()`);
      const again = await onUntil(`!!${row} && !${el("rerunreview")}`);
      await applyLatest(edDir, [{ op: "add_marker", t: 0.1, label: "other" }]);
      const stale = await onUntil(`!!${el("rerunreview")} && !!${row} && (function (n) { return n.disabled === true || n.getAttribute("aria-disabled") === "true"; })(${row}.querySelector(".findfix"))`);
      check("  after another edit the list is kept and its fix is disabled until the review runs again", again && stale, await on(`[!!${row}, !!${el("rerunreview")}]`));
      // the loop point: this cut starts dark and ends light, so the last frame back to the first jumps
      const jump = `document.querySelector('#findings li[data-type="loop_picture_jump"]')`, point = `document.querySelector("#looppoints .looppoint")`;
      const shown = `!!${jump} && !!${point} && (function (i) { return !!i && i.complete && i.naturalWidth > i.naturalHeight; })(${point}.querySelector("img"))`;
      check("an ordinary review says nothing about the loop point", await on(`!document.querySelector("#looppoints") && !${jump}`));
      await on(`${el("runloop")} && ${el("runloop")}.click()`);
      check("Check loop point shows the last and first frames side by side, what was measured and the finding", await onUntil(shown), await on(`document.body.textContent.slice(0, 600)`));
      // the page is at its new size once it has laid itself out for it: the narrow mark matches the width, and a frame later the re-render is drawn
      const size = async (width: number, height: number) => {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sid);
        await onUntil(`document.getElementById("app").hasAttribute("data-narrow") === ${width <= 1100}`);
        await on(`new Promise(function (ok) { requestAnimationFrame(function () { requestAnimationFrame(function () { ok(true); }); }); })`);
      };
      for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
        await size(w, h);
        await on(`document.querySelector('#lang [data-value="${l}"]').click()`);
        const words = l === "vi" ? "Trái: khung hình cuối" : "Left: the last frame";
        await onUntil(`!!${point} && ${point}.textContent.indexOf("${words}") >= 0`);
        await on(`${point}.scrollIntoView({ block: "start", inline: "end" })`);
        const fits = `(function (p) { if (!p) return false; var r = p.getBoundingClientRect(), i = p.querySelector("img").getBoundingClientRect(); return p.textContent.indexOf("${words}") >= 0 && p.scrollWidth <= p.clientWidth + 1 && i.width > 100 && i.right <= r.right + 1 && r.right <= innerWidth + 1 && r.left >= -1; })(${point})`;
        const fitted = await on(fits);
        const { data } = await cdp("Page.captureScreenshot", { format: "png" }, sid), out = join(process.env.AGENTCUT_UI_SHOTS ?? tmp, `loop-${l}-${w}.png`);
        writeFileSync(out, Buffer.from(data, "base64"));
        console.log(`    screenshot: ${out}`);
        check(`  the loop point fits its panel (${l}, ${w} px), in the picture too`, fitted && await on(fits), await on(`[innerWidth, document.getElementById("main").scrollLeft]`));
      }
      await on(`document.querySelector('#lang [data-value="en"]').click()`);
      await size(1440, 900);
      const sw = `document.querySelector('#loopplay input')`;
      await onUntil(`!!${sw}`);
      await on(`${sw} && ${sw}.click()`);
      let set = false;
      for (let i = 0; i < 100 && !set; i++) { await sleep(100); set = doc().settings.loop_playback === true; }
      check("the Plays on repeat switch saves the setting", set, doc().settings);
      await onUntil(`!!${el("rerunreview")}`);
      await on(`${el("runreview")}.click()`);
      check("  and Run review then checks the loop point by itself", await onUntil(`!${el("rerunreview")} && ${shown}`), await on(`${el("reviewfor")}.textContent`));
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      ed.server.closeAllConnections?.();
      await new Promise((ok) => ed.server.close(ok));
    }
  }
  // Directions on the Templates rail: a page of its own on a project with shots and a title. Clicking a direction is one apply_direction (one revision, the same clip ids),
  // its name and description are shown in both languages, and one undo restores the cut.
  console.log("directions");
  {
    const dDir = join(tmp, "directions"), src = join(media, "dir-a.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=8", "-pix_fmt", "yuv420p", src);
    api.create(dDir, { preset: "square" });
    await applyLatest(dDir, [{ op: "import_media", path: src, id: "da" }]);
    await applyLatest(dDir, [{ op: "add_clip", track: "main", asset: "da", in: 0, duration: 3, id: "d1" }, { op: "add_clip", track: "main", asset: "da", in: 3, duration: 3, id: "d2" }, { op: "add_clip", track: "text", text: "Hello", attach_to: "d1", offset: 0.2, duration: 1, id: "dt" }]);
    const ui2 = await startUi(dDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    const doc = () => JSON.parse(readFileSync(join(dDir, "project.json"), "utf8")), ids = (tl: any) => tl.tracks.flatMap((x: any) => x.clips).map((c: any) => c.id).join();
    const el = (id: string) => `document.getElementById("${id}")`, card = (n: string) => `document.querySelector('[data-direction="${n}"]')`;
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.navigate", { url: ui2.url }, sid);
      await onUntil(`${el("rev")}.textContent.indexOf("rev ") === 0 && !!${el("tab-templates")}`);
      await on(`${el("tab-templates")}.click()`);
      const shown = await onUntil(`!!${card("tender")} && !!${card("playful")} && !!${card("cinematic")}`);
      const en = (await on(`${card("playful")}.textContent`)) as string;
      check("the Templates rail lists the directions with their names and what they do", shown && /Playful/.test(en) && /quick cuts/.test(en), en);
      await on(`document.querySelector('#lang [data-value="vi"]').click()`);
      const vi = await onUntil(`/Vui nhộn/.test(${card("playful")}.textContent) && /cắt nhanh/.test(${card("playful")}.textContent)`);
      check("  in Vietnamese too", vi, await on(`${card("playful")}.textContent`));
      await on(`document.querySelector('#lang [data-value="en"]').click()`);
      const rev0 = doc().revision, ids0 = ids(doc());
      await on(`${card("playful")}.click()`);
      let done = false;
      for (let i = 0; i < 100 && !done; i++) { await sleep(100); const tl = doc(); done = tl.revision === rev0 + 1 && tl.tracks.find((x: any) => x.id === "main").clips.every((c: any) => c.color?.look === "vivid" && c.motion === "pulse"); }
      check("clicking one is one revision that restyles the shots and keeps every clip id", done && ids(doc()) === ids0, [doc().revision, ids(doc())]);
      const seen = await onUntil(`${el("rev")}.textContent.indexOf("rev " + ${doc().revision}) === 0 && !(${el("undo")}.disabled || ${el("undo")}.getAttribute("aria-disabled") === "true")`);
      await on(`${el("undo")}.click()`);
      let back = false;
      for (let i = 0; i < 100 && !back; i++) { await sleep(100); const tl = doc(); back = tl.revision === rev0 + 2 && tl.tracks.find((x: any) => x.id === "main").clips.every((c: any) => !c.color && !c.motion); }
      check("  and one undo takes the direction out", seen && back, [seen, doc().revision]);
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      ui2.server.closeAllConnections?.();
      await new Promise((ok) => ui2.server.close(ok));
    }
  }
  // The first picture goes first: until the viewer's first /api/frame has its answer, the page asks for no thumbnail (timeline strip or media pool); then they load,
  // at low priority, and a clip far off screen asks for none until it is scrolled to. A page on a project of its own, whose far clip's file has moved away (so the answer is an error,
  // and that clip's pool thumbnail fails); the DevTools Fetch domain holds that page's /api/frame requests until the row lets them go.
  console.log("first picture before thumbnails");
  {
    const firstDir = join(tmp, "first"), far = join(media, "far.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=4", "-pix_fmt", "yuv420p", far);
    api.create(firstDir, { preset: "square" });
    await applyLatest(firstDir, [
      { op: "add_clip", track: "main", src: join(media, "a.mp4"), id: "fa", in: 1, duration: 2 }, // tiles at 1.5, 2.5 and 3.0 s of a 3 s file: the last is past its last frame
      { op: "add_clip", track: "main", src: join(media, "p.jpg"), id: "fp", duration: 1.5 },
      { op: "add_clip", track: "overlay", src: far, id: "far", in: 1, duration: 2, at: 120 }, // 120 s at 80 px/s: 9600 px right of the view
    ]);
    const farAsset = clipIn(JSON.parse(readFileSync(join(firstDir, "project.json"), "utf8")), "far").asset as string;
    renameSync(far, far + ".away");
    const fu = await startUi(firstDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    const held: string[] = [], thumbs = new Map<string, { url: string; priority: string[]; status?: number; type?: string }>(); // request id -> the thumbnail's path and query, every priority Chrome gave it, its answer
    const listen = (m: MessageEvent) => {
      const msg = JSON.parse(String(m.data));
      if (msg.sessionId !== sid) return;
      if (msg.method === "Fetch.requestPaused") held.push(msg.params.requestId);
      if (msg.method === "Network.requestWillBeSent" && msg.params.request.url.includes("/api/thumb/")) { const u = new URL(msg.params.request.url); thumbs.set(msg.params.requestId, { url: u.pathname + u.search, priority: [msg.params.request.initialPriority] }); }
      if (msg.method === "Network.resourceChangedPriority") thumbs.get(msg.params.requestId)?.priority.push(msg.params.newPriority);
      if (msg.method === "Network.responseReceived") { const r = thumbs.get(msg.params.requestId); if (r) Object.assign(r, { status: msg.params.response.status, type: msg.params.response.mimeType }); }
    };
    ws!.addEventListener("message", listen);
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Network.enable", {}, sid);
      await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/frame*" }] }, sid);
      await cdp("Page.navigate", { url: fu.url }, sid);
      const shown = await onUntil(`[].map.call(document.querySelectorAll("#lanes .clip"), function (n) { return n.dataset.id; }).sort().join() === "fa,fp" && document.querySelectorAll("#mlist .asset").length === 3`); // far, 9600 px right of the view, is not drawn
      const frameHeld = await until(() => held.length > 0, 8000, 40);
      // a seek while that frame is on its way aborts it for a newer one: an aborted request is no answer, so the thumbnails still wait
      const rb = await on(`(function(){var r=document.getElementById("ruler").getBoundingClientRect();return {x:r.left+1*+document.getElementById("zoom").getAttribute("aria-valuenow"),y:r.top+r.height/2}})()`);
      for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: rb.x, y: rb.y, button: "left", clickCount: 1 }, sid);
      const reHeld = await until(() => held.length > 1, 8000, 40);
      await sleep(300); // a thumbnail the abort let go would be asked for within this
      const srcs = await on(`[].filter.call(document.querySelectorAll(".clip img, #mlist img"), function (i) { return i.getAttribute("src") !== null; }).length`);
      check("while the viewer's first frame is on its way, the page asks for no thumbnail, also after a seek replaced that request", shown && frameHeld && reHeld && thumbs.size === 0 && srcs === 0, { shown, frameHeld, reHeld, thumbs: [...thumbs.values()], srcs });
      await cdp("Fetch.disable", {}, sid); // the held frame and every later one go through
      for (const id of held.splice(0)) await cdp("Fetch.continueRequest", { requestId: id }, sid).catch(() => {});
      const pool = `/api/thumb/${encodeURIComponent(farAsset)}?t=0.00&placeholder`;
      const loaded = await onUntil(`document.getElementById("vstat").textContent !== "" && [].every.call(document.querySelectorAll('.clip:not([data-id="far"]) img, #mlist img'), function (i) { return i.complete; })`)
        && await until(() => [...thumbs.values()].some((r) => r.url === pool) && [...thumbs.values()].every((r) => r.status !== undefined), 8000, 40);
      const got = [...thumbs.values()], failing = ["/api/thumb/a?t=3.00&placeholder", pool]; // past the 3 s file's last frame; the file that moved away
      check("  once it has its answer (here an error: a file is missing), the strips and the media pool load, at low priority; a frame that cannot be made is a placeholder, not a broken image",
        loaded && got.length > 0 && got.every((r) => r.priority.every((p) => p === "Low") && r.status === 200 && r.type === (failing.includes(r.url) ? "image/svg+xml" : "image/jpeg"))
        && failing.every((u) => got.some((r) => r.url === u)), { loaded, got, vstat: await on(`document.getElementById("vstat").textContent`) });
      const still = await on(`[].map.call(document.querySelectorAll('[data-id="fp"] .clip-thumbs img'), function (i) { return new URL(i.src).searchParams.get("t"); }).join()`);
      check("  a still's strip asks for its one picture in every tile", still === "0.00,0.00", still);
      const farTiles = await on(`document.querySelectorAll('[data-id="far"]').length`);
      check("  a clip far off screen is not drawn and asks for no frame", farTiles === 0 && got.every((r) => !r.url.startsWith(`/api/thumb/${encodeURIComponent(farAsset)}?t=`) || r.url === pool), { farTiles, got: got.map((r) => r.url) });
    } finally {
      ws!.removeEventListener("message", listen);
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      fu.server.closeAllConnections?.();
      await new Promise((ok) => fu.server.close(ok));
    }
  }

  // The media pool: the project's assets, an import by path, a file dropped from the desktop (uploaded into media/, then imported), an asset dragged onto a lane
  console.log("media pool");
  {
    const names = () => js(`[].map.call(document.querySelectorAll("#mlist .asset"), function (n) { return n.dataset.asset; }).sort().join()`);
    check("the Media tab lists every asset of the project", await untilPage("assets", `${atRev(load().revision)} && document.querySelectorAll("#mlist .asset").length === ${Object.keys(load().assets).length}`)
      && await names() === Object.keys(load().assets).sort().join(), await names());
    const jpgId = Object.entries(load().assets).find(([, a]: any) => a.path.endsWith(".jpg"))![0];
    await js(`__set($("msearch"), ".JPG")`);
    check("  the search box keeps the assets whose id or file name has the text (any case)", await untilPage("filtered", `document.querySelectorAll("#mlist .asset").length >= 1`) && (await names()).split(",").every((id: string) => (load().assets[id].path as string).toLowerCase().includes(".jpg")) && (await names()).includes(jpgId), await names());
    await js(`__set($("msearch"), "")`);
    const png = join(media, "imported.png");
    ff("-f", "lavfi", "-i", "color=c=orange:size=64x64", "-frames:v", "1", png);
    await js(`(function(){__set(document.querySelector("#mimport input"), ${JSON.stringify(png)}); document.querySelector("#mimport button").click();})()`);
    check("Plan import with a path shows the plan: the file, ticked, and Import 1", await untilPage("plan", `!!document.querySelector('#plist .prow[data-name="imported.png"][data-status="new"] input:checked') && $("pimport").textContent === ${JSON.stringify(t("planImport", 1))}`)
      && !Object.values(load().assets).some((a: any) => a.path.endsWith("imported.png")), await js(`$("mplan") && $("mplan").textContent`));
    await click("#pimport");
    check("  Import imports it as a job of the task center, and the plan row says imported", await untilFile((tl) => Object.values(tl.assets).some((a: any) => a.path.endsWith("imported.png")))
      && await untilPage("row imported", `!!document.querySelector('#plist .prow[data-name="imported.png"][data-status="imported"]') && !!document.querySelector('#tasklist .task[data-kind="import"][data-status="done"]')`), await js(`$("mplan").textContent`));
    await untilPage("import seen", atRev(load().revision));
    { // a folder: its files, with the ones already in the project and the ones AgentCut does not import named; unticking leaves a file out
      const fold = join(tmp, "browser-folder");
      mkdirSync(fold, { recursive: true });
      copyFileSync(png, join(fold, "again.png"));
      ff("-f", "lavfi", "-i", "color=c=green:size=64x64", "-frames:v", "1", join(fold, "one.png"));
      ff("-f", "lavfi", "-i", "color=c=navy:size=64x64", "-frames:v", "1", join(fold, "two.png"));
      writeFileSync(join(fold, "notes.txt"), "x");
      const r0 = load().revision, n0 = Object.keys(load().assets).length;
      await js(`(function(){__set(document.querySelector("#mimport input"), ${JSON.stringify(fold)}); document.querySelector("#mimport button").click();})()`);
      check("a folder's plan lists each file: new ones ticked, a duplicate of an asset and a text file named with why", await untilPage("folder plan", `document.querySelectorAll("#plist .prow").length === 4
        && !!document.querySelector('#plist .prow[data-name="again.png"][data-status="duplicate"]') && !!document.querySelector('#plist .prow[data-name="notes.txt"][data-status="unsupported"]')
        && document.querySelectorAll("#plist .prow input:checked").length === 2`), await js(`$("mplan").textContent`));
      await click('#plist .prow[data-name="two.png"] input');
      await untilPage("one picked", `$("pimport").textContent === ${JSON.stringify(t("planImport", 1))}`);
      await click("#pimport");
      check("  Import brings in only the ticked file, in one revision", await untilFile((tl) => Object.keys(tl.assets).length === n0 + 1) && load().revision === r0 + 1
        && Object.values(load().assets).some((a: any) => a.path.endsWith("one.png")) && !Object.values(load().assets).some((a: any) => a.path.endsWith("two.png"))
        && await untilPage("skipped", `!!document.querySelector('#plist .prow[data-name="two.png"][data-status="skipped"]')`), await js(`$("mplan").textContent`));
      await click("#pclose");
      await untilPage("import 2 seen", `${atRev(load().revision)} && !$("mplan")`);
    }
    const before = Object.keys(load().assets).length;
    await js(`(async function(){
      var b = await fetch("/media/" + encodeURIComponent(${JSON.stringify(jpgId)})).then(function (r) { return r.blob(); }), dt = new DataTransfer();
      dt.items.add(new File([b], "dropped.jpg", { type: "image/jpeg" }));
      var m = $("media"); m.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true })); m.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    check("a file dropped on the Media tab is copied into the project's media/ and imported", await untilFile((tl) => Object.keys(tl.assets).length === before + 1 && Object.values(tl.assets).some((a: any) => /media[\\/]dropped\.jpg$/.test(a.path)))
      && existsSync(join(dir, "media", "dropped.jpg")), { paths: Object.values(load().assets).map((a: any) => a.path), msg: await js(`$("msg").textContent`) });
    await untilPage("dropped listed", `${atRev(load().revision)} && document.querySelectorAll("#mlist .asset").length === ${before + 1}`);
    { // a drop of three files whose second is past the upload limit: the first lands and is imported, the message names the one never sent
      const jpgPath = String(load().assets[jpgId].path), jpgSize = readFileSync(resolve(dir, jpgPath)).length;
      process.env.AGENTCUT_UPLOAD_MAX_MB = String((jpgSize + 100) / 2 ** 20); // just past the jpg; the server is in this process and reads it per upload
      const revDrop = load().revision;
      try {
        await js(`(async function(){
          var b = await fetch("/media/" + encodeURIComponent(${JSON.stringify(jpgId)})).then(function (r) { return r.blob(); }), dt = new DataTransfer();
          dt.items.add(new File([b], "first.jpg", { type: "image/jpeg" })); dt.items.add(new File([new Uint8Array(${jpgSize} + 1000)], "big.jpg", { type: "image/jpeg" })); dt.items.add(new File([new Uint8Array(10)], "after.jpg", { type: "image/jpeg" }));
          $("media").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        })()`);
        check("  a drop stopped by a file past the upload limit keeps what it imported before it, and names the files it did not send", await untilPage("not uploaded", `$("msg").className === "err" && $("msg").textContent.indexOf("big.jpg") >= 0 && $("msg").textContent.endsWith(${JSON.stringify(t("notUploaded", "after.jpg"))})`)
          && load().revision === revDrop + 1 && Object.values(load().assets).some((a: any) => /media[\\/]first\.jpg$/.test(a.path)) && !existsSync(join(dir, "media", "big.jpg")) && !existsSync(join(dir, "media", "after.jpg")),
          { msg: await js(`$("msg").textContent`), rev: load().revision, revDrop });
      } finally { delete process.env.AGENTCUT_UPLOAD_MAX_MB; }
      await untilPage("first listed", atRev(load().revision));
    }
    { // two files in one drop: each is imported, the second at the revision the first one's import returned. The page's stream is closed for the drop,
      // so its own state stays at the revision from before the first import (as it does until the 150 ms poll delivers): the row never depends on that race
      await untilPage("current before the drop", atRev(load().revision));
      await js(`window.__es.forEach(function (e) { e.close(); })`);
      const revTwo = load().revision;
      await js(`(async function(){
        var b = await fetch("/media/" + encodeURIComponent(${JSON.stringify(jpgId)})).then(function (r) { return r.blob(); }), dt = new DataTransfer();
        dt.items.add(new File([b], "two-a.jpg", { type: "image/jpeg" })); dt.items.add(new File([b], "two-b.jpg", { type: "image/jpeg" }));
        $("media").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      })()`);
      const paths = (tl: any) => Object.values(tl.assets).map((a: any) => String(a.path));
      check("  a drop of two files imports both, one step each, also while the page's own state has not caught up", await untilFile((tl) => tl.revision === revTwo + 2 && ["two-a.jpg", "two-b.jpg"].every((n) => paths(tl).some((p) => p.endsWith(n))))
        && await untilPage("two done", `$("msg").className !== "err"`), { rev: load().revision, revTwo, paths: paths(load()), msg: await js(`$("msg").textContent`) });
      await js(`location.reload()`); // a new stream: the page follows the project again
      await untilPage("two listed", `${atRev(load().revision)} && !!$("tab-media")`);
      await click("#tab-media");
    }
    // the import queue: a row per file with its bytes and state, the queue's count and bytes; a file already in the project waits for a choice;
    // Cancel stops a file waiting or being sent (nothing lands, the scratch goes); a failed import retries without sending the file again; Resume sends the held ones
    console.log("media import queue");
    {
      const scratch = () => (existsSync(join(dir, ".agentcut", "tmp")) ? readdirSync(join(dir, ".agentcut", "tmp")).filter((f) => f.startsWith("upload-")) : []);
      const row = (n: string) => `document.querySelector('#qlist .qitem[data-name="${n}"]')`, stateOf = (n: string) => `(${row(n)} || {dataset:{}}).dataset.state`;
      const paths = () => Object.values(load().assets).map((a: any) => String(a.path));
      await js(`(function(){
        window.__wav = function (name, n) { var b = new ArrayBuffer(44 + n), v = new DataView(b), s = function (o, x) { for (var i = 0; i < x.length; i++) v.setUint8(o + i, x.charCodeAt(i)); };
          s(0, "RIFF"); v.setUint32(4, 36 + n, true); s(8, "WAVE"); s(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 48000, true);
          v.setUint32(28, 96000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, n, true); return new File([b], name, { type: "audio/wav" }); };
        window.__drop = function (files) { var dt = new DataTransfer(); files.forEach(function (f) { dt.items.add(f); }); $("media").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); };
      })()`);
      // a file already in the project: same name, same size -> nothing sent until Import a copy, which lands beside it (never over it)
      const revD = load().revision, droppedId = Object.entries(load().assets).find(([, a]: any) => /media[\\/]dropped\.jpg$/.test(a.path))![0];
      await js(`(async function(){ var b = await fetch("/media/" + encodeURIComponent(${JSON.stringify(droppedId)})).then(function (r) { return r.blob(); }); __drop([new File([b], "dropped.jpg", { type: "image/jpeg" })]); })()`);
      check("a dropped file already in the project (same name and size) is marked a duplicate, naming the asset, and nothing is sent", await untilPage("duplicate", `${stateOf("dropped.jpg")} === "duplicate" && ${row("dropped.jpg")}.textContent.indexOf(${JSON.stringify(droppedId)}) >= 0`)
        && load().revision === revD && !existsSync(join(dir, "media", "dropped-1.jpg")), await js(`$("mqueue")?.textContent`));
      await click('#qlist .qitem[data-name="dropped.jpg"] .qanyway');
      check("  Import a copy copies it beside the first (dropped-1.jpg) and imports it as a new asset; the first file is untouched", await untilFile((tl) => tl.revision === revD + 1 && paths().some((p) => /media[\\/]dropped-1\.jpg$/.test(p)))
        && existsSync(join(dir, "media", "dropped.jpg")) && await untilPage("copy done", `${stateOf("dropped.jpg")} === "done"`), { rev: load().revision, revD, paths: paths() });
      await click("#qclear");
      await untilPage("queue cleared", `!$("mqueue")`);
      // three files sent slowly: the first shows its bytes, the second is cancelled while it waits, the third while it is being sent
      await untilPage("current", atRev(load().revision));
      const revQ = load().revision, SIZE = 1_000_000;
      await page("Network.enable");
      await page("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 500_000 });
      try {
        await js(`__drop([__wav("qa.wav", ${SIZE}), __wav("qb.wav", ${SIZE}), __wav("qc.wav", ${SIZE})])`);
        check("a drop of three files lists each, the first being sent with its byte progress, the queue counting 0 of 3 and its bytes",
          await untilPage("progress", `${stateOf("qa.wav")} === "uploading" && +${row("qa.wav")}.querySelector('[role="progressbar"]').getAttribute("aria-valuenow") > 0 && +${row("qa.wav")}.querySelector('[role="progressbar"]').getAttribute("aria-valuenow") < ${SIZE + 44}
            && ${stateOf("qb.wav")} === "waiting" && ${stateOf("qc.wav")} === "waiting" && $("mqueue").textContent.indexOf(${JSON.stringify(t("qTitle", 0, 3))}) >= 0`, 10_000), await js(`$("mqueue")?.textContent`));
        await click('#qlist .qitem[data-name="qb.wav"] .qcancel');
        check("  Cancel on a waiting file drops it from the count", await untilPage("qb cancelled", `${stateOf("qb.wav")} === "cancelled" && $("mqueue").textContent.indexOf(${JSON.stringify(t("qTitle", 0, 2))}) >= 0`), await js(`$("mqueue")?.textContent`));
        check("  the first is imported, then the third is sent", await untilPage("qc sending", `${stateOf("qa.wav")} === "done" && ${stateOf("qc.wav")} === "uploading" && +${row("qc.wav")}.querySelector('[role="progressbar"]').getAttribute("aria-valuenow") > 0`, 20_000),
          await js(`$("mqueue")?.textContent`));
        await click('#qlist .qitem[data-name="qc.wav"] .qcancel');
        check("  Cancel while a file is being sent stops it: nothing lands in media/ and the server removes its scratch",
          await untilPage("qc cancelled", `${stateOf("qc.wav")} === "cancelled"`) && await until(() => scratch().length === 0, 5000) && !existsSync(join(dir, "media", "qc.wav")) && !existsSync(join(dir, "media", "qb.wav")),
          { scratch: scratch(), media: readdirSync(join(dir, "media")) });
        check("  one import for the queue: qa.wav only", await untilFile((tl) => tl.revision === revQ + 1) && paths().some((p) => /media[\\/]qa\.wav$/.test(p)) && !paths().some((p) => /q[bc]\.wav$/.test(p)), { rev: load().revision, revQ, paths: paths() });
      } finally { await page("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await page("Network.disable"); } // the rest of the run without the network domain, as before
      await click("#qclear");
      // a partial failure: the page is behind (its stream closed, an agent saved), so the first file's import is a conflict after its bytes landed. The file after it
      // is held; Retry import (after Reload) imports the copy already in media/ without sending it again, and Resume sends the held one
      await untilPage("current again", atRev(load().revision));
      await js(`window.__es.forEach(function (e) { e.close(); })`);
      await applyLatest(dir, [{ op: "add_marker", t: 0.5, label: "agent" }]);
      const revP = load().revision;
      await js(`__drop([__wav("qd.wav", 2000), __wav("qe.wav", 2000)])`);
      check("an import refused as a conflict after its upload: the row is failed with Retry import, the next file held, its copy in media/ kept",
        await untilPage("conflict row", `${stateOf("qd.wav")} === "failed" && !!${row("qd.wav")}.querySelector(".qretry") && ${row("qd.wav")}.querySelector(".qretry").textContent === ${JSON.stringify(t("qRetryImport"))} && ${stateOf("qe.wav")} === "held" && !!$("qresume")`)
        && existsSync(join(dir, "media", "qd.wav")) && !existsSync(join(dir, "media", "qe.wav")) && load().revision === revP, await js(`[$("mqueue")?.textContent, $("msg").textContent]`));
      await click("#st-reload");
      await untilPage("reloaded", atRev(revP));
      await click('#qlist .qitem[data-name="qd.wav"] .qretry');
      check("  Retry import imports the copy already in media/: one asset, no second copy, the held file still held", await untilFile((tl) => tl.revision === revP + 1 && paths().some((p) => /media[\\/]qd\.wav$/.test(p)))
        && !existsSync(join(dir, "media", "qd-1.wav")) && await untilPage("qd done", `${stateOf("qd.wav")} === "done" && ${stateOf("qe.wav")} === "held"`), { rev: load().revision, media: readdirSync(join(dir, "media")) });
      await click("#qresume");
      check("  Resume sends and imports the held file", await untilFile((tl) => tl.revision === revP + 2 && paths().some((p) => /media[\\/]qe\.wav$/.test(p))) && await untilPage("qe done", `${stateOf("qe.wav")} === "done" && $("mqueue").textContent.indexOf(${JSON.stringify(t("qTitle", 2, 2))}) >= 0`),
        { rev: load().revision, q: await js(`$("mqueue")?.textContent`) });
      await js(`location.reload()`);
      await untilPage("following again", `${atRev(load().revision)} && !!$("tab-media")`);
      await click("#tab-media");
      // the type filter keeps the assets of one kind
      await js(`$("mkind").querySelector('[data-value="audio"]').click()`);
      const audio = Object.entries(load().assets).filter(([, a]: any) => a.kind === "audio").map(([id]) => id).sort().join();
      check("the Audio filter lists exactly the audio assets", await untilPage("audio only", `[].map.call(document.querySelectorAll("#mlist .asset"), function (n) { return n.dataset.asset; }).sort().join() === ${JSON.stringify(audio)}`), await names());
      // Moments: Index measures the media as a task, a search lists source ranges with their frame, and Insert adds one as a clip
      await js(`$("mkind").querySelector('[data-value="moments"]').click()`);
      await untilPage("moments view", `!!$("mindex")`);
      await click("#mindex");
      check("Moments: Index runs as a task of the task center, then lists the media's moments", await untilPage("indexed", `!!document.querySelector('#tasklist .task[data-kind="moments"][data-status="done"]') && document.querySelectorAll("#mresults .moment").length > 0`, 120_000),
        await js(`$("moments").textContent.slice(0, 300)`));
      const vids = JSON.stringify(Object.entries(load().assets).filter(([, a]: any) => a.kind === "video").map(([id]) => id));
      const first = await js(`(function(){ var m = [].filter.call(document.querySelectorAll("#mresults .moment"), function (n) { return ${vids}.indexOf(n.dataset.asset) >= 0; })[0]; m.setAttribute("data-pick", "1"); return { asset: m.dataset.asset, start: Number(m.dataset.start) }; })()`);
      const nMain = load().tracks.find((t: any) => t.id === "main").clips.length;
      await js(`document.querySelector('#mresults .moment[data-pick="1"] .minsert').click()`);
      check("  Insert adds that range of the source to the timeline as one edit", await untilFile((tl) => tl.tracks.find((t: any) => t.id === "main")?.clips.length === nMain + 1
        && tl.tracks.find((t: any) => t.id === "main").clips.at(-1).asset === first.asset && tl.tracks.find((t: any) => t.id === "main").clips.at(-1).in === first.start), first);
      await js(`__set($("mquery"), "zzzz-nothing"); $("mfind").click()`);
      check("  a search nothing matches says so and how matching works", await untilPage("none", `document.querySelectorAll("#mresults .moment").length === 0 && $("moments").textContent.indexOf(${JSON.stringify(t("momNoneHint"))}) >= 0`));
      await js(`$("mkind").querySelector('[data-value="all"]').click()`);
      await untilPage("all kinds", `document.querySelectorAll("#mlist .asset").length === ${Object.keys(load().assets).length}`);
    }
    await untilPage("the page shows the project as the Insert left it", atRev(load().revision)); // the drop below is stamped with the page's revision: a page still one behind gets a conflict
    await js(`(function(){
      var item = [].filter.call(document.querySelectorAll("#mlist .asset"), function (n) { return n.dataset.asset === ${JSON.stringify(jpgId)}; })[0], dt = new DataTransfer();
      item.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
      var lane = [].filter.call(document.querySelectorAll(".lane"), function (l) { return l.dataset.track === "overlay"; })[0], r = lane.querySelector(".lclips").getBoundingClientRect(), x = r.left + 1.5 * ${zoomPps};
      lane.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, clientX: x, clientY: r.top + 5, bubbles: true, cancelable: true }));
      lane.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, clientX: x, clientY: r.top + 5, bubbles: true, cancelable: true }));
    })()`);
    const onOverlay = (tl: any) => tl.tracks.find((t: any) => t.id === "overlay").clips.find((c: any) => c.asset === jpgId);
    check("an asset dragged onto a lane is added to that track at the drop time", await untilFile((tl) => !!onOverlay(tl) && Math.abs(Number(onOverlay(tl).start) - 1.5) < 0.02), [load().tracks.find((t: any) => t.id === "overlay").clips, await js(`$("msg").textContent`)]);
  }
  console.log("track headers and waveforms");
  {
    const tone = join(media, "tone.wav");
    ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", tone);
    await applyLatest(dir, [{ op: "add_clip", track: "music", src: tone, duration: 2, id: "tone1" }]);
    check("an audio clip shows its waveform: one bar per 2 px of the clip", await untilPage("wave", `(function(){var n=${node("tone1")}, p=n && n.querySelector(".wave path"); return !!p && (p.getAttribute("d").match(/M/g) || []).length === Math.floor(parseFloat(n.style.width) / 2);})()`),
      await js(`(function(){var n=${node("tone1")}; return n && [n.style.width, n.querySelector(".wave path") && n.querySelector(".wave path").getAttribute("d").slice(0, 80)];})()`));
    const toggle = (track: string, f: string) => js(`[].filter.call(document.querySelectorAll(".lane"), function (l) { return l.dataset.track === ${JSON.stringify(track)}; })[0].querySelector('[data-toggle="${f}"]').click()`);
    const trackOf = (tl: any, id: string) => tl.tracks.find((t: any) => t.id === id);
    await untilPage("tone seen", atRev(load().revision));
    await toggle("overlay", "hidden");
    check("the eye toggle in a track header hides the track (update_track)", await untilFile((tl) => trackOf(tl, "overlay").hidden === true), trackOf(load(), "overlay"));
    await untilPage("hidden seen", `${atRev(load().revision)} && [].some.call(document.querySelectorAll('[data-toggle="hidden"][aria-pressed="true"]'), function (b) { return b.closest(".lane").dataset.track === "overlay"; })`);
    await toggle("overlay", "hidden");
    check("  and shows it again", await untilFile((tl) => trackOf(tl, "overlay").hidden === false), trackOf(load(), "overlay"));
    await untilPage("shown seen", atRev(load().revision));
    await toggle("music", "muted");
    check("the mute toggle mutes the track; an audio track has no eye toggle", await untilFile((tl) => trackOf(tl, "music").muted === true)
      && await js(`![].filter.call(document.querySelectorAll(".lane"), function (l) { return l.dataset.track === "music"; })[0].querySelector('[data-toggle="hidden"]')`), trackOf(load(), "music"));
    await untilPage("muted seen", atRev(load().revision));
    await toggle("overlay", "locked");
    check("the lock toggle locks the track and the lane shows it", await untilFile((tl) => trackOf(tl, "overlay").locked === true)
      && await untilPage("locked lane", `[].some.call(document.querySelectorAll(".lane.locked"), function (l) { return l.dataset.track === "overlay"; })`), trackOf(load(), "overlay"));
    await untilPage("lock seen", atRev(load().revision));
    const ovId = trackOf(load(), "overlay").clips[0].id, beforeLock = readFileSync(join(dir, "project.json"), "utf8");
    await clickClip(ovId);
    await js(`$("msg").className = ""; $("delc").click()`);
    check("  deleting a clip of the locked track is refused by name and changes nothing", await untilPage("locked msg", `$("msg").className === "err" && $("msg").textContent.indexOf("locked") >= 0`)
      && readFileSync(join(dir, "project.json"), "utf8") === beforeLock, await js(`$("msg").textContent`));
    await toggle("overlay", "locked");
    check("  and the toggle unlocks it", await untilFile((tl) => trackOf(tl, "overlay").locked === false), trackOf(load(), "overlay"));
    await untilPage("unlock seen", atRev(load().revision));
  }
  console.log("export dialog");
  {
    await lang("vi"); // the range fields read a dot decimal in every language (vi-VN reads "0.500" as 500 with its own number format)
    await untilPage("vi", `$("play").textContent === "Phát"`);
    await click("#exportb");
    check("Export… opens the dialog", await untilPage("export open", `$("export").open`));
    check("  its range fields say their unit once", await js(`[].map.call($("export").querySelectorAll(".nfield"), function (l) { return (l.textContent.match(/\\(s\\)/g) || []).length; }).join()`) === "1,1",
      await js(`[].map.call($("export").querySelectorAll(".nfield"), function (l) { return l.textContent; })`));
    await pick(`$("eformat")`, "webm");
    await pick(`$("equality")`, "draft");
    await js(`$("eto").focus(); $("eto").select()`);
    await page("Input.insertText", { text: "1e" }); // Chrome takes this text in a number field but cannot read it (a second dot it refuses as typed)
    await click("#ego");
    await sleep(300);
    check("  an end the field cannot read blocks Export", await js(`$("export").open && $("eto").validity.badInput && !$("out").textContent`), await js(`[$("export").open, $("out").textContent]`));
    await typeIn(`$("eto")`, "5");
    await typeIn(`$("eto")`, "");
    check("  a cleared end field is empty again (the export runs to the end)", await js(`$("eto").value === ""`), await js(`$("eto").value`));
    await typeIn(`$("eto")`, "0.500");
    await click("#ego");
    check("the dialog's export writes the chosen format, an end of 0.500 read as half a second in Vietnamese too, and the result shows its QA",
      await untilPage("exported", `!$("export").open && !!document.querySelector('#out a[href$=".webm"]') && !!$("qa")`, 120_000)
      && await js(`$("qa").className === "qaok"`) && Math.abs(parseFloat(await js(`$("out").querySelector(".mut").textContent`)) - 0.5) < 0.05,
      await js(`[$("msg").textContent, $("out").textContent.slice(0, 300)]`));
    await lang("en");
    await click("#exportb");
    await untilPage("export open for m4v", `$("export").open`);
    await pick(`$("eformat")`, "m4v");
    await click("#ego");
    check("an M4V export plays inside the editor and downloads like an MP4, under its own format's name",
      await untilPage("m4v exported", `!$("export").open && !!document.querySelector('#out a[download][href$=".m4v"]') && !__off("render")`, 120_000)
      && await js(`document.querySelector("#out a[download]").textContent.trim() === "Download M4V" && window.__hvcAsked === 0`)
      && (await click("#view-output"), await untilPage("m4v player", `$("render-player").open && $("render-video").readyState >= 2 && $("render-video").duration > 0`))
      && await js(`document.querySelector("#out a[download]").href === $("render-video").src`),
      await js(`[!!$("view-output"), $("out").textContent.slice(0, 300), $("render-player") && $("render-player").open]`));
    await press("Escape", "Escape", 27);
    await untilPage("m4v player closed", `!$("render-player").open`);
    await click("#exportb");
    await untilPage("export open for hevc", `$("export").open`);
    await pick(`$("eformat")`, "mp4");
    await pick(`$("ecodec")`, "hevc");
    await click("#ego");
    check("an HEVC MP4 export in a browser that cannot decode HEVC offers only the download, and says why",
      await untilPage("hevc exported", `!$("export").open && !!document.querySelector('#out a[download][href$=".mp4"]') && !__off("render")`, 120_000)
      && await js(`!$("view-output") && window.__hvcAsked > 0 && $("out").textContent.indexOf("does not support HEVC playback") >= 0`),
      await js(`[!!$("view-output"), window.__hvcAsked, $("msg").textContent, $("out").textContent.slice(0, 300)]`));
    await js(`window.__hvcOk = true`);
    await lang("vi"); await lang("en"); // a redraw: the page asks again
    check("  and in a browser that can, it offers View in editor", await untilPage("hevc playable", `!!$("view-output") && $("out").textContent.indexOf("does not support HEVC playback") < 0`),
      await js(`[!!$("view-output"), window.__hvcAsked]`));
    // Portable copy: from the export dialog, a task that writes a new project folder in renders/ and shows its path
    const pkgBefore = readdirSync(join(dir, "renders")).filter((n) => n.includes("-portable-"));
    await click("#exportb");
    await untilPage("export open for package", `$("export").open`);
    await click("#epkg");
    check("Portable copy in the export dialog runs as a task and shows the new folder in renders/", await untilPage("package done", `!$("export").open && !!document.querySelector('#tasklist .task[data-kind="package"][data-status="done"] .tfolder')`, 120_000)
      && (() => { const made = readdirSync(join(dir, "renders")).filter((n) => n.includes("-portable-") && !pkgBefore.includes(n)); return made.length === 1 && existsSync(join(dir, "renders", made[0], "project.json")); })(),
      await js(`[$("msg").textContent, document.querySelector('#tasklist') && $("tasklist").textContent.slice(0, 300)]`));
    // The hand-off to another editor: from the same dialog, with the baking switch, its estimate before the start, and the files in renders/.
    // On a short timeline of its own (one graded shot), undone below: baking the long one the suite has built up would take minutes and gigabytes
    const whole = load();
    await applyLatest(dir, [{ op: "replace_timeline", timeline: { ...whole, settings: { ...whole.settings, effects: [], duration: null }, markers: [], tracks: [{ id: "main", kind: "video", magnetic: true, clips: [{ id: "hand", type: "video", asset: Object.keys(whole.assets).find((k) => whole.assets[k].path.endsWith("a.mp4")), duration: 1, color: { saturation: 0.2 } }] }] } }], { allowLargeDelete: true });
    await untilPage("short timeline", atRev(load().revision));
    const made = () => readdirSync(join(dir, "renders"));
    await click("#exportb");
    await untilPage("export open for hand-off", `$("export").open`);
    await pick(`$("eformat")`, "FCPXML (Final Cut Pro)");
    check("a hand-off format offers the baking switch, off, and none of the render's fields", await js(`!!$("ebake") && !$("ecodec") && !$("efrom") && !$("ebake-estimate")`), await js(`$("export").textContent.slice(0, 400)`));
    await click("#ebake");
    const estimated = () => untilPage("estimate", `!!$("ebake-estimate") && /\\d/.test($("ebake-estimate").textContent)`, 60_000);
    check("  ticked, it says how many files, how large and how long before anything is written", await estimated() && !made().some((n) => n.endsWith(" media")), await js(`$("export").textContent.slice(0, 500)`));
    for (const l of ["en", "vi"] as const) for (const [w, h] of [[1440, 900], [360, 768]]) {
      await press("Escape", "Escape", 27);
      await viewport(1440);
      await lang(l); await viewport(w, h);
      await click("#exportb");
      await untilPage("export open", `$("export").open`);
      await estimated();
      check(`  the dialog fits (${l}, ${w} px)`, await untilPage(`fits ${l} ${w}`, `(function(){ var d = $("export"), b = d.getBoundingClientRect(), f = d.querySelector("form"); return b.left >= -1 && b.right <= innerWidth + 1 && f.scrollWidth <= f.clientWidth + 1 && $("ego").getBoundingClientRect().right <= innerWidth + 1; })()`), await js(`JSON.stringify($("export").getBoundingClientRect())`));
      await shot(`bake-${l}-${w}`);
    }
    await dialogShort("export");
    await press("Escape", "Escape", 27);
    await viewport(1440); await lang("en");
    await click("#exportb");
    await untilPage("export open to bake", `$("export").open`);
    await estimated();
    await click("#ego");
    check("  the export writes the file and its media folder into renders/ and says to keep them together", await untilPage("baked", `!$("export").open && !!$("handoff") && $("handoff").textContent.indexOf(" media") >= 0 && !__off("render")`, 120_000)
      && made().some((n) => n.endsWith(".fcpxml")) && made().some((n) => n.endsWith(" media") && readdirSync(join(dir, "renders", n)).length > 0), await js(`[$("msg").textContent, $("out").textContent.slice(0, 400)]`));
    for (const w of [1440, 360]) {
      await viewport(w, w === 360 ? 768 : 900);
      await js(`$("handoff").scrollIntoView({ block: "center", inline: "end" })`);
      await shot(`handoff-en-${w}`);
      await js(`$("main").scrollLeft = 0`);
    }
    await viewport(1440);
    await click("#exportb");
    await untilPage("export open for otio", `$("export").open`);
    await pick(`$("eformat")`, "OTIO (DaVinci Resolve, Premiere)");
    await click("#ebake"); // the switch kept its state: off again
    await click("#ego");
    check("  without the switch an OTIO file is offered for download", await untilPage("otio", `!$("export").open && !!document.querySelector('#handoff a[download][href$=".otio"]')`, 60_000), await js(`[$("msg").textContent, $("out").textContent.slice(0, 400)]`));
    await api.undo(dir, 1, load().revision);
    await untilPage("the long timeline back", atRev(load().revision));
    // the dialog keeps its choice: left on a render format for the rows below
    await click("#exportb");
    await untilPage("export open to reset", `$("export").open`);
    await pick(`$("eformat")`, "mp4");
    await press("Escape", "Escape", 27);
    await untilPage("export closed", `!$("export").open`);
  }
  // The page's commands: one list (src/ui/actions.ts) behind the keys, the command palette (Cmd/Ctrl+K) and the shortcut list (?). J, K and L are the
  // transport: L plays forwards (again: faster), J backwards (the still picture walked back, as a drag shows it), K stops. I and O mark the range Play
  // and the export dialog use. A command that cannot run says why. A text field, a composition and an open dialog keep their keys.
  console.log("commands and transport keys");
  {
    const lbl = (k: Parameters<typeof t>[0]) => JSON.stringify(t(k));
    const off = (a: Parameters<typeof t>[0], why: Parameters<typeof t>[0]) => JSON.stringify(t("cmdOff", t(a), t(why)));
    const key = (k: string, code: string, vk: number, mods = 0) => press(k, code, vk, k.length === 1 && !(mods & 6) ? k : undefined, mods);
    const KEY = { i: ["i", "KeyI", 73], o: ["o", "KeyO", 79], j: ["j", "KeyJ", 74], k: ["k", "KeyK", 75], l: ["l", "KeyL", 76], s: ["s", "KeyS", 83], m: ["m", "KeyM", 77], f: ["f", "KeyF", 70] } as const;
    const hit = (k: keyof typeof KEY) => { const [ch, code, vk] = KEY[k]; return key(ch, code, vk); };
    const fps = load().settings.fps;
    const stopped = `$("play").textContent === ${lbl("play")} && !$("vrate") && $("video").style.display === "none"`;
    const opt = (id: string) => `document.querySelector('#palette [role=option] .cmd[data-id="${id}"]')`;
    const palette = async (q: string, id: string) => {
      await js(`document.activeElement.blur()`);
      await key("k", "KeyK", 75, 2);
      await untilPage("palette", `$("palette").open`);
      await page("Input.insertText", { text: q });
      return await untilPage(`${id} listed`, `!!${opt(id)}`) && (await press("ArrowDown", "ArrowDown", 40), untilPage(`${id} highlighted`, `document.activeElement.getAttribute("aria-activedescendant") === ${opt(id)}.closest("[role=option]").id`));
    };
    await applyLatest(dir, [{ op: "add_clip", track: "keys", type: "color", color: "red", id: "kc", at: 0, duration: 2 }]);
    await untilPage("kc drawn", `${atRev(load().revision)} && !!${node("kc")}`);
    await js(`$("scroll").scrollLeft = 0; document.activeElement.blur(); window.__rb = []; window.__ft = []; (function(){ var f = window.fetch; window.fetch = function (u, o) {
      if (String(u) === "/api/render") window.__rb.push(JSON.parse(o.body)); if (String(u).indexOf("/api/frame?") === 0) window.__ft.push(+new URL(String(u), location.href).searchParams.get("t"));
      if (window.__lightPicture && String(u).indexOf("/api/frame?") === 0 && String(u).indexOf("&light=1") > 0) return Promise.resolve(new Response(window.__lightPicture)); return f.apply(this, arguments); }; })()`);
    // the shortcut list: ? opens it over a keyboard-focused button (? is not a button's key), Escape closes it and gives the focus back
    await js(`$("tasksb").focus()`); // the Tab walk starts in the header, before the commands button
    check("Tab reaches the commands button in the header", await tabTo(`e.id === "cmdb"`), await js(`document.activeElement.id`));
    await key("?", "Slash", 191, 8);
    check("? opens the keyboard shortcut list, grouped, each command with its key, each key named for assistive tech",
      await untilPage("help open", `$("keyhelp").open && $("keyhelp").textContent.indexOf(${lbl("keysTitle")}) >= 0`)
      && await js(`(function(){ var d = $("keyhelp"), k = d.querySelectorAll("dt [role=img]"); return k.length === 20 && [].every.call(k, function (x) { return !!x.getAttribute("aria-label"); })
        && d.querySelectorAll("section h3").length === 5 && d.textContent.indexOf(${lbl("aReverse")}) >= 0 && d.textContent.indexOf(${lbl("aMarkIn")}) >= 0; })()`),
      await js(`$("keyhelp").textContent.slice(0, 400)`));
    await press("Escape", "Escape", 27);
    check("  Escape closes it and the focus is back on the button", await untilPage("help closed", `!$("keyhelp").open && document.activeElement.id === "cmdb"`), await js(`document.activeElement.id`));
    await lang("vi");
    await untilPage("vi", `$("play").textContent === "Phát"`);
    await js(`document.activeElement.blur()`);
    await key("?", "Slash", 191, 8);
    check("  in Vietnamese the list reads in Vietnamese", await untilPage("vi help", `$("keyhelp").open && $("keyhelp").textContent.indexOf("Phím tắt") >= 0 && $("keyhelp").textContent.indexOf("Phát lùi") >= 0`),
      await js(`$("keyhelp").textContent.slice(0, 300)`));
    await dialogShort("keyhelp");
    await press("Escape", "Escape", 27);
    await untilPage("vi help closed", `!$("keyhelp").open`);
    // the palette: Ctrl+K (Cmd on a Mac) opens it with the query focused; a search finds a command by its name in the page's language; Enter runs it
    await key("k", "KeyK", 75, 2);
    check("Ctrl+K opens the command palette with its search field focused", await untilPage("palette", `$("palette").open && document.activeElement.getAttribute("role") === "combobox"`),
      await js(`[$("palette").open, document.activeElement.outerHTML.slice(0, 120)]`));
    await page("Input.insertText", { text: "phóng to" });
    check("  a Vietnamese search finds Zoom in by its Vietnamese name, and lists only matching commands",
      await untilPage("vi search", `!!${opt("zin")} && $("palette").querySelectorAll("[role=option]").length < 5`), await js(`$("palette").textContent.slice(0, 300)`));
    await press("Escape", "Escape", 27);
    await untilPage("palette closed", `!$("palette").open`);
    await lang("en");
    await untilPage("en", `$("play").textContent === "Play"`);
    const pps0 = await js(zoomPps) as number, pps1 = Math.round(Math.min(400, pps0 * 1.5));
    await palette("zoom in", "zin");
    await ENTER();
    check("  Down highlights the first match and Enter runs it: the palette closes and the timeline zooms in", await untilPage("zoomed", `!$("palette").open && ${zoomPps} === ${pps1}`),
      await js(`[$("palette").open, ${zoomPps}, ${pps0}]`));
    await key("-", "Minus", 189);
    check("- zooms out", await untilPage("zoomed out", `!$("palette").open && ${zoomPps} === ${Math.round(pps1 / 1.5)}`), await js(zoomPps));
    await key("=", "Equal", 187);
    check("= (the + key) zooms in", await untilPage("zoomed in", `${zoomPps} > ${Math.round(pps1 / 1.5)}`), await js(zoomPps));
    await key("Z", "KeyZ", 90, 8);
    check("Shift+Z fits the whole timeline in view", await untilPage("fit", `$("scroll").scrollLeft === 0 && ${zoomPps} * parseFloat($("dur").textContent) <= $("scroll").clientWidth`),
      await js(`[${zoomPps}, $("dur").textContent, $("scroll").clientWidth]`));
    await zoomTo(100); // a whole number of px per second again: the rows read the time off the playhead's position
    await palette("clear in", "clear");
    check("  a command that cannot run now is listed with the reason", await js(`${opt("clear")}.dataset.off === "true" && ${opt("clear")}.textContent.indexOf(${lbl("offNoMarks")}) >= 0`), await js(`${opt("clear")}.textContent`));
    await ENTER();
    check("  and running it says why, and changes nothing", await untilPage("off said", `!$("palette").open && $("msg").className === "err" && $("msg").textContent === ${off("aClearMarks", "offNoMarks")}`),
      await js(`$("msg").textContent`));
    // I and O at their boundaries, then the range
    await js(`document.activeElement.blur()`);
    await seekTo(0);
    await hit("o");
    check("O at the very start is refused with the reason; no mark is set", await untilPage("out refused", `$("msg").textContent === ${off("aMarkOut", "offAtStart")} && !$("inout")`), await js(`$("msg").textContent`));
    await seekTo(1);
    await hit("i");
    await seekTo(2);
    await hit("o");
    const range = await js(`$("inout") && [+$("inout").dataset.a, +$("inout").dataset.b]`) as number[] | null;
    const [A, B] = range ?? [NaN, NaN];
    check("I and O mark the range at the playhead, drawn over the ruler", Math.abs(A - 1) < 0.02 && Math.abs(B - 2) < 0.02 && await js(`$("msg").textContent.indexOf("Out at 00:02") === 0`), [range, await js(`$("msg").textContent`)]);
    // Play with marks plays the range: from its in mark when the playhead is outside it
    await seekTo(0.3);
    await js(`window.__rb = []`);
    await SPACE();
    check("Space with a range plays the range: from the in mark (the playhead was before it) to the out mark",
      await untilPage("range play asked", `window.__rb.length === 1`) && await js(`Math.abs(window.__rb[0].start - ${A}) < 1e-6 && Math.abs(window.__rb[0].end - ${B}) < 1e-6 && window.__rb[0].play === true`),
      await js(`window.__rb`));
    await hit("k");
    check("  K stops it", await untilPage("k stopped", stopped), await js(`[$("play").textContent, !!$("vrate")]`));
    // L plays forwards; L again is twice as fast, said on the viewer and given to the video; K stops it and the speed is 1x again
    await js(`window.__rb = []`);
    await hit("l");
    await untilPage("l asked", `window.__rb.length === 1`);
    await hit("l");
    check("L plays forwards inside the range up to its out mark; L again doubles the speed and the viewer says so",
      await untilPage("2x", `!!$("vrate") && $("vrate").textContent === ${JSON.stringify(t("rateFwd", 2))}`)
      && await js(`window.__rb[0].start >= ${A} - 1e-6 && window.__rb[0].start < ${B} && Math.abs(window.__rb[0].end - ${B}) < 1e-6`),
      await js(`[window.__rb, $("vrate") && $("vrate").textContent, $("play").textContent]`));
    check("  the video plays at that speed", await untilPage("video 2x", `$("play").textContent === "Stop" && $("video").playbackRate === 2`, 120_000), await js(`[$("play").textContent, $("video").playbackRate]`));
    await hit("k");
    check("  K stops it, and the next Play is at 1x", await untilPage("k stopped", stopped) && await js(`!$("vrate")`), await js(`[$("play").textContent, $("video").playbackRate]`));
    // J plays backwards from inside the range to its in mark: the playhead walks back, the viewer asks for the pictures on the way, then it stops at the mark
    // The walk asks for its next picture once the last one is answered, so how many it asks for in its 0.8 s is the renderer's speed. Here its light requests
    // are answered at once, with a picture drawn before it starts; the exact ones still go to the server.
    await js(`fetch("/api/frame?t=1&scale=0.25&light=1").then(function (r) { if (!r.ok) throw new Error("no light picture: " + r.status); return r.blob(); }).then(function (b) { window.__lightPicture = b; })`);
    await js(`window.__ft = []`);
    await seekTo(1.8);
    // the click's own picture, asked on its release at the playhead's time (the request's t has 3 decimals): earlier requests may still be on their way
    await untilPage("seek frame asked", `(function () { var t = (parseFloat($("ph").style.left) - parseFloat(getComputedStyle($("ruler")).marginLeft)) / ${zoomPps};
      return Math.abs(t - 1.8) < 0.02 && window.__ft.some(function (x) { return Math.abs(x - t) < 6e-4; }); })()`);
    // read and cleared in one step, so no request falls between; the playhead's time is the latest of them (the click's exact one may follow, at the same time)
    const tJ = Math.max(await nowT(), ...(await js(`(function () { var a = window.__ft; window.__ft = []; return a; })()`) as number[]).filter((x) => Math.abs(x - 1.8) < 0.02));
    await hit("j");
    const samples: number[] = [];
    for (let n = 0; n < 4; n++) { await sleep(120); samples.push(await nowT()); }
    check("J plays backwards: the Play button reads Stop, the viewer says the speed, the playhead only moves back",
      await js(`$("play").textContent === "Stop" && !!$("vrate") && $("vrate").textContent === ${JSON.stringify(t("rateBack", 1))}`) && samples[0] < tJ && samples.every((x, n) => n === 0 || x <= samples[n - 1]) && samples[3] > A,
      { tJ, samples, rate: await js(`$("vrate") && $("vrate").textContent`) });
    check("  it stops at the in mark and shows that frame", await untilPage("j stopped", stopped, 4000) && Math.abs(await nowT() - A) < 1e-3 && await untilPage("frame at in", `$("vstat").textContent.indexOf("ms/frame") > 0`),
      { t: await nowT(), vstat: await js(`$("vstat").textContent`) });
    const ft = await js(`window.__lightPicture = null; window.__ft`) as number[];
    check("  on the way the viewer asked for pictures going back in time, inside the range", ft.length >= 3 && ft.every((x) => x >= A - 1e-3 && x <= tJ + 1e-3) && ft[0] > ft[ft.length - 2], { ft, tJ, A });
    await hit("j");
    check("J at the in mark is refused with the reason, and nothing moves", await untilPage("j refused", `$("msg").textContent === ${off("aReverse", "offAtStart")}`) && await js(stopped) && Math.abs(await nowT() - A) < 1e-3,
      await js(`$("msg").textContent`));
    await seekTo(1.8);
    await hit("j"); await hit("j");
    check("J twice walks back twice as fast", await untilPage("j 2x", `!!$("vrate") && $("vrate").textContent === ${JSON.stringify(t("rateBack", 2))}`), await js(`$("vrate") && $("vrate").textContent`));
    await SPACE();
    check("  Space stops a backwards play too, the playhead on a frame", await untilPage("space stopped j", stopped) && Math.abs((await nowT()) * fps - Math.round((await nowT()) * fps)) < 1e-2, await nowT());
    // the export dialog takes the range; with the marks cleared it is the whole timeline again
    await click("#exportb");
    check("Export… opened with a range set fills From and To with it", await untilPage("export range", `$("export").open && Math.abs(+$("efrom").value - ${A}) < 1e-6 && Math.abs(+$("eto").value - ${B}) < 1e-6`),
      await js(`[$("efrom").value, $("eto").value]`));
    await js(`window.__rb = []`);
    await click("#ego");
    check("  and the export renders that range: its request and the file's length", await untilPage("range exported", `!$("export").open && !!document.querySelector("#out a[download]") && !__off("render")`, 120_000)
      && await js(`window.__rb.length === 1 && Math.abs(window.__rb[0].start - ${A}) < 1e-6 && Math.abs(window.__rb[0].end - ${B}) < 1e-6`)
      && Math.abs(parseFloat(await js(`$("out").querySelector(".mut").textContent`)) - (B - A)) < 0.05,
      await js(`[window.__rb, $("out").textContent.slice(0, 200)]`));
    await palette("clear in", "clear");
    await untilPage("clear runnable", `${opt("clear")}.dataset.off !== "true"`);
    await ENTER();
    check("Clear in and out from the palette removes the range", await untilPage("cleared", `!$("palette").open && !$("inout")`), await js(`$("msg").textContent`));
    await click("#exportb");
    check("  with the marks cleared, the dialog's range is the whole timeline again", await untilPage("export whole", `$("export").open && $("efrom").value === "" && $("eto").value === ""`), await js(`[$("efrom").value, $("eto").value]`));
    await press("Escape", "Escape", 27);
    await untilPage("export closed", `!$("export").open`);
    // S splits the selected clip at the playhead, M adds a marker there; each is one undoable edit
    await clickClip("kc");
    await untilPage("kc selected", `$("selinfo").textContent.indexOf("kc on ") === 0`);
    await seekTo(2.5);
    const revS = load().revision, keysTrack = (tl: any) => tl.tracks.find((x: any) => x.id === "keys");
    await hit("s");
    check("S with the playhead outside the selected clip says so, and changes nothing", await untilPage("s refused", `$("msg").textContent === ${off("toolSplit", "offNotInside")}`) && load().revision === revS,
      await js(`$("msg").textContent`));
    await seekTo(0.5);
    await hit("s");
    check("S splits the clip clicked with the mouse at the playhead (a clicked clip keeps no letter keys)", await untilFile((tl) => tl.revision === revS + 1 && keysTrack(tl).clips.length === 2
      && Math.abs(Number(keysTrack(tl).clips[1].start) - 0.5) < 0.02), keysTrack(load()));
    await untilPage("split seen", atRev(load().revision));
    const ours = (tl: any) => (tl.markers ?? []).filter((m: any) => Math.abs(m.t - 0.5) < 0.02 && m.label === "").length, mk0 = ours(load());
    await hit("m");
    check("M adds a marker at the playhead", await untilFile((tl) => tl.revision === revS + 2 && ours(tl) === mk0 + 1), load().markers);
    await untilPage("marker seen", atRev(load().revision));
    await key("z", "KeyZ", 90, 2);
    check("  Ctrl+Z undoes it", await untilFile((tl) => tl.revision === revS + 3 && ours(tl) === mk0), { rev: load().revision, revS, markers: load().markers });
    await untilPage("undo seen", atRev(load().revision));
    // the keys stay out of text: a search field takes the letters, a composition is not a command; a keyboard-focused button keeps Space, not J
    await js(`$("msearch").focus()`);
    await hit("j");
    check("in a text field J is typed, not run", await js(`$("msearch").value === "j" && ${stopped}`), await js(`[$("msearch").value, $("play").textContent]`));
    await js(`__set($("msearch"), ""); $("msearch").blur()`);
    const ime = await js(`(function(){ var e = new KeyboardEvent("keydown", { key: "l", isComposing: true, bubbles: true, cancelable: true }); document.body.dispatchEvent(e); return e.defaultPrevented; })()`);
    await sleep(200);
    check("a key that is part of a composition (IME) runs nothing", !ime && await js(`window.__rb.length === 1 && ${stopped}`), await js(`window.__rb.length`));
    await seekTo(1.8);
    check("Tab reaches Contact sheet", await tabTo(`e.id === "sheet"`), await js(`document.activeElement.id`));
    await hit("j");
    check("  on a keyboard-focused button J still plays backwards", await untilPage("j on button", `!!$("vrate") && document.activeElement.id === "sheet"`), await js(`[document.activeElement.id, $("vrate") && $("vrate").textContent]`));
    await hit("k");
    await untilPage("k stopped", stopped);
    // F shows the viewer full screen, F again leaves it
    await js(`document.activeElement.blur()`);
    await hit("f");
    check("F shows the viewer full screen", await untilPage("full", `document.fullscreenElement === $("stage")`), await js(`String(document.fullscreenElement && document.fullscreenElement.id)`));
    await hit("f");
    check("  and F again leaves full screen", await untilPage("unfull", `!document.fullscreenElement`));
    await applyLatest(dir, [{ op: "remove_track", id: "keys" }]);
    await untilPage("keys removed", atRev(load().revision));
  }
  console.log("review and history panels");
  {
    await viewport(1024, 768);
    await reload();
    check("at 1024×768 the panels start collapsed and the tools remain accessible",
      await untilPage("narrow editor loaded with the tools collapsed", `$("panel-toggle")?.getAttribute("aria-expanded") === "false" && $("tab-media").getBoundingClientRect().width > 0 && $("lpanel").getBoundingClientRect().width === 0 && !!$("rev").textContent`));
    await click("#panel-toggle");
    await click("#tab-history");
    check("at 1024×768 the collapsed rail opens History and Escape returns focus to its toggle",
      await untilPage("narrow history", `$("panel-toggle").getAttribute("aria-expanded") === "true" && $("history").getBoundingClientRect().width > 0`)
      && (await press("Escape", "Escape", 27), await untilPage("narrow panel closed", `document.activeElement === $("panel-toggle") && !$("lpanel").getBoundingClientRect().width`)));
    check("Music is reachable in the timeline at 1024×768", await js(`(() => {
      const lane = document.querySelector('.lane[data-track="music"]');
      lane.scrollIntoView({ block: "nearest", inline: "nearest" });
      return lane.getBoundingClientRect().bottom <= $("scroll").getBoundingClientRect().bottom + 1;
    })()`));
    await viewport(1440);
    {
      const panelOpen = `$("panel-toggle").getAttribute("aria-expanded") === "true" && $("lpanel").getBoundingClientRect().width > 0`;
      const panelShut = `$("panel-toggle").getAttribute("aria-expanded") === "false" && !$("lpanel").getBoundingClientRect().width`;
      await click("#tab-history");
      await press("Escape", "Escape", 27);
      await viewport(1024, 768);
      check("Escape in a wide window leaves the panel open: narrowing the window afterwards still shows it", await untilPage("still open", panelOpen), await js(`$("panel-toggle").getAttribute("aria-expanded")`));
      await click("#panel-toggle");
      await untilPage("closed by its toggle", panelShut);
      await click("#tab-media");
      check("at 1024×768 picking a tool on the collapsed rail opens its panel", await untilPage("narrow pick", `${panelOpen} && $("tab-media").getAttribute("aria-selected") === "true"`));
      await click("#panel-toggle");
      await untilPage("closed again", panelShut);
      await js(`$("tab-media").focus()`);
      await press("ArrowDown", "ArrowDown", 40);
      check("  and moving along the rail with the keyboard opens it too", await untilPage("narrow rail key", `${panelOpen} && document.activeElement.getAttribute("aria-selected") === "true" && document.activeElement.id !== "tab-media"`));
      await click("#panel-toggle");
      await untilPage("closed for the rest", panelShut);
      await js(`$("zfit").focus()`);
      await press("Tab", "Tab", 9);
      check("Tab from the zoom controls reaches the timeline, a region named for it",
        await js(`document.activeElement === $("scroll") && $("scroll").getAttribute("role") === "region" && $("scroll").getAttribute("aria-label") === ${JSON.stringify(t("timeline"))}`), await js(`[document.activeElement.id, document.activeElement.className]`));
      await viewport(1440);
    }
    await applyLatest(dir, [{ op: "add_clip", track: "text", text: "Blink", at: 0.3, duration: 0.2, id: "blink" }]);
    await untilPage("blink seen", atRev(load().revision));
    await click("#tab-media");
    await js(`$("tab-media").focus()`);
    await press("ArrowDown", "ArrowDown", 40);
    const second = await js(`document.querySelectorAll("#rail [role=tab]")[1].id`);
    check("the tool rail is a vertical tab list: Down opens the next tool and moves focus to it", await untilPage("rail down", `document.activeElement.id === ${JSON.stringify(second)} && document.activeElement.getAttribute("aria-selected") === "true"`), await js(`document.activeElement.id`));
    const railMod = await modKey("ArrowDown");
    check("  Down with Cmd, Ctrl or Alt stays the browser's: not cancelled, the same tool stays open and focused", railMod.every(([, cancelled]) => !cancelled)
      && await js(`document.activeElement.id === ${JSON.stringify(second)} && document.activeElement.getAttribute("aria-selected") === "true"`), { railMod, at: await js(`document.activeElement.id`) });
    await press("End", "End", 35);
    check("  End the last", await untilPage("rail end", `document.activeElement === document.querySelector("#rail [role=tab]:last-child")`), await js(`document.activeElement.id`));
    check("  the page is still drawn after the rail moved (no exception unmounted it)", await untilPage("still drawn", `!!$("zfit")`), consoleErrors.slice(-5));
    // every tool's name is shown in full on the rail (a long one wraps, never cut off), in both languages
    const railCut = `[].filter.call(document.querySelectorAll("#rail .rbtn span"), function (s) { var b = s.getBoundingClientRect(), r = $("rail").getBoundingClientRect(); return s.scrollWidth > s.clientWidth + 1 || s.scrollHeight > s.clientHeight + 1 || b.left < r.left || b.right > r.right; }).map(function (s) { return s.textContent; })`;
    const cutEn = await js(railCut) as string[];
    const textTab = (label: string) => `$("tab-lib-text").querySelector("span").textContent === ${JSON.stringify(label)}`;
    const shownEn = await untilPage("en rail", textTab(t("railText")));
    await lang("vi");
    const shownVi = await untilPage("vi rail", textTab("Văn bản"));
    const cutVi = await js(railCut) as string[];
    await lang("en");
    const backEn = await untilPage("en rail again", textTab(t("railText")));
    check("every rail label is shown in full, in English and Vietnamese", shownEn && shownVi && backEn && cutEn.length === 0 && cutVi.length === 0, { shownEn, shownVi, backEn, cutEn, cutVi });
    const ppsBefore = await js(zoomPps) as number;
    await js(`$("scroll").scrollLeft = 500`);
    await click("#zfit");
    check("Fit timeline zooms so the whole timeline shows from its start", await untilPage("fit", `$("scroll").scrollLeft === 0 && ${zoomPps} * parseFloat($("dur").textContent) <= $("scroll").clientWidth`),
      await js(`[$("scroll").scrollLeft, ${zoomPps}, $("dur").textContent, $("scroll").clientWidth]`));
    await zoomTo(ppsBefore); // the rows below seek by clicking the ruler at the scale they set up
    await click("#tab-review");
    await click("#runreview");
    const short = `[].filter.call(document.querySelectorAll("#findings li"), function (l) { return l.dataset.type === "text_too_short" && l.textContent.indexOf("blink") >= 0; })[0]`;
    check("Run review lists the findings, a text too short to read among them", await untilPage("findings", `!!${short}`, 60_000), await js(`$("review").textContent.slice(0, 300)`));
    await js(`${short}.click()`);
    check("  clicking a finding selects its clip and seeks to its time", await untilPage("finding selected", `$("selinfo").textContent.indexOf("blink on ") === 0`) && Math.abs(await nowT() - 0.3) < 0.02, await js(`[$("selinfo").textContent, $("time").textContent]`));
    await applyLatest(dir, [{ op: "add_marker", t: 0.41, label: "p1" }]);
    await applyLatest(dir, [{ op: "add_marker", t: 0.42, label: "p2" }], { why: "mark the beat before the cut" });
    await untilPage("markers seen", atRev(load().revision));
    await click("#tab-history");
    check("the History tab lists the edits newest first, with their authors", await untilPage("history", `document.querySelectorAll("#hundo > li").length >= 2 && document.querySelector("#hundo > li button.hu").textContent === "add_marker"`)
      && await js(`document.querySelector("#hundo > li .mut").textContent`) === "by test", await js(`$("history").textContent.slice(0, 200)`));
    { // why: a reason recorded with an edit shows as its own line, in both languages
      const whyLine = `document.querySelector("#hundo > li [data-role=why]")?.textContent`;
      await untilPage("why seen", `${atRev(load().revision)} && !!${whyLine}`);
      check("the History tab shows an edit's why beside it", (await js(whyLine)) === t("why", "mark the beat before the cut"), await js(whyLine));
      await lang("vi");
      check("  and its label follows the language switch", await untilPage("why vi", `${whyLine} === ${JSON.stringify("vì: mark the beat before the cut")}`), await js(whyLine));
      await lang("en");
      await untilPage("why en", `${whyLine} === ${JSON.stringify("why: mark the beat before the cut")}`);
    }
    const revH = load().revision;
    await js(`document.querySelectorAll("#hundo > li button.hu")[1].click()`);
    check("  clicking the second newest undoes it and the newest in one step", await untilFile((tl) => tl.revision === revH + 2 && !(tl.markers ?? []).some((m: any) => m.label === "p1" || m.label === "p2")), load().markers);
    await untilPage("redo listed", `${atRev(load().revision)} && document.querySelectorAll("#hredo > li").length === 2`);
    await js(`document.querySelectorAll("#hredo > li button.hr")[1].click()`);
    check("  and the redo list brings both back", await untilFile((tl) => ["p1", "p2"].every((l) => (tl.markers ?? []).some((m: any) => m.label === l))), load().markers);
    { // Apply of a JSON draft: its answer and the server's state event come in either order (one is held until the page has handled the other), and the box ends the same
      const track = load().tracks.filter((tr: any) => tr.kind !== "audio" && !tr.hidden && !tr.locked && !tr.magnetic).at(-1).id, box = () => js(`JSON.parse($("insp").value)`);
      const draft = (part: object) => js(`$("insp").value = JSON.stringify(Object.assign(${JSON.stringify(part)}, JSON.parse($("insp").value), ${JSON.stringify(part)}), null, 2)`); // a new key goes first; the server puts it last
      /** press Apply; the page handles `first`, then `between` runs, then the page gets the other one */
      const applyIn = async (first: "state" | "answer", between: () => Promise<unknown> = async () => {}) => {
        const rev = load().revision + 1, answered = `$("msg").textContent.indexOf(${JSON.stringify(t("applied", rev))}) === 0`;
        await js(first === "answer" ? `window.__heldStates = []` : `(function () { var f = window.fetch; window.fetch = function (u) { var r = f.apply(this, arguments); if (String(u) !== "/api/ops") return r; window.fetch = f; return new Promise(function (go) { window.__answer = function () { go(r); }; }); }; })()`);
        await click("#applyc");
        const one = await untilPage(first + " handled", first === "answer" ? `${answered} && window.__heldStates.length > 0` : atRev(rev));
        await between();
        await js(first === "answer" ? `(function () { var l = window.__heldStates; window.__heldStates = null; l.forEach(function (f) { f(); }); })()` : `window.__answer()`);
        return one && await untilPage("both handled", `${answered} && ${atRev(rev)}`);
      };
      await applyLatest(dir, [{ op: "add_clip", track, type: "text", text: "Order", at: 1, duration: 0.5, id: "ordj" }], { author: "agent-x" });
      await untilPage("ordj seen", `${atRev(load().revision)} && !!${node("ordj")}`);
      await clickClip("ordj");
      await click("#itab-more");
      await untilPage("ordj json", `JSON.parse($("insp").value).id === "ordj"`);
      for (const [first, opacity] of [["state", 0.7], ["answer", 0.6]] as const) {
        await draft({ text: "Mine, " + first });
        await applyLatest(dir, [{ op: "update_clip", id: "ordj", set: { opacity } }], { author: "agent-x" });
        const noted = await untilPage("ordj drift", `${atRev(load().revision)} && !!$("inspdrift")`), both = await applyIn(first), saved = clipIn(load(), "ordj");
        check(`Apply of a draft over an agent's edit, the ${first} first: the note is gone and the box shows the clip as saved`,
          noted && both && saved.text === "Mine, " + first && saved.opacity === opacity && await untilPage("box as saved", `!$("inspdrift") && $("insp").value === ${JSON.stringify(JSON.stringify(saved, null, 2))}`, 3000), { noted, both, saved, box: await box(), note: await js(`!!$("inspdrift")`) });
        // typed on after the press: the draft stays, nobody else changed the clip so there is no note, and the next Apply sends what was typed
        await js(`document.querySelector("#inspdrift button")?.click()`);
        const key = first === "state" ? "rotation" : "scale", typed = "Typed on, " + first;
        await draft({ [key]: 2 });
        const kept = await applyIn(first, () => draft({ text: typed })) && (await box()).text === typed && !(await js(`!!$("inspdrift")`)), seen = await box();
        await click("#applyc");
        check("  and a draft typed on after the press stays, without a note, and applies next", await untilFile((tl) => { const c = clipIn(tl, "ordj"); return c?.text === typed && c?.[key] === 2 && c?.opacity === opacity; }, 3000) && kept, { kept, seen, saved: clipIn(load(), "ordj") });
        await untilPage("typed on applied", atRev(load().revision));
        await js(`document.querySelector("#inspdrift button")?.click()`);
        // the same over an agent's edit: the box still lacks that edit, so the note stays until the person takes the latest
        await draft({ text: "Mine again" });
        await applyLatest(dir, [{ op: "update_clip", id: "ordj", set: { opacity: 0.3 } }], { author: "agent-x" });
        await untilPage("ordj drift again", `${atRev(load().revision)} && !!$("inspdrift")`);
        const again = await applyIn(first, () => draft({ text: typed })), held = await box(), note = await js(`!!$("inspdrift")`);
        check("  typed on over an agent's edit the box does not show: the draft and the note stay", again && held.text === typed && held.opacity === opacity && note, { again, held, note });
        await js(`document.querySelector("#inspdrift button")?.click()`);
      }
      await applyLatest(dir, [{ op: "remove_clip", id: "ordj" }], { author: "agent-x" });
      await untilPage("ordj gone", atRev(load().revision));
    }
    { // the History as the activity of everyone editing: an agent's edit beside a JSON draft, a removed clip, the comparison, the undo scope, the limit
      const authorsText = (pairs: [number, string][]) => pairs.map(([n, a]) => t("nBy", n, a)).join(", ");
      // on the top drawn track: the rows above left full-canvas colour clips over the text track at 1 s, and the comparison must show the clip
      const topTrack = load().tracks.filter((tr: any) => tr.kind !== "audio" && !tr.hidden && !tr.locked && !tr.magnetic).at(-1).id;
      await applyLatest(dir, [{ op: "add_clip", track: topTrack, type: "text", text: "Act B", at: 1, duration: 0.5, id: "actb" }], { author: "agent-x" });
      await untilPage("actb seen", `${atRev(load().revision)} && !!${node("actb")}`);
      await clickClip("actb");
      await click("#itab-more");
      await untilPage("actb json", `JSON.parse($("insp").value).id === "actb"`);
      await js(`(function(){var c=JSON.parse($("insp").value); c.text="Mine"; $("insp").value=JSON.stringify(c,null,2);})()`);
      await applyLatest(dir, [{ op: "update_clip", id: "actb", set: { opacity: 0.5 } }], { author: "agent-x" });
      check("an agent's edit of the clip a JSON draft is open on keeps the draft and says the clip changed", await untilPage("drift", `${atRev(load().revision)} && !!$("inspdrift") && JSON.parse($("insp").value).text === "Mine"`),
        await js(`[$("insp").value.slice(0, 80), !!$("inspdrift")]`));
      await click("#applyc");
      check("  Apply sends only the draft's own field: the agent's opacity stays", await untilFile((tl) => { const c = clipIn(tl, "actb"); return c?.text === "Mine" && c?.opacity === 0.5; }), clipIn(load(), "actb"));
      await untilPage("drift gone", `!$("inspdrift")`);
      await applyLatest(dir, [{ op: "remove_clip", id: "actb" }], { author: "agent-x" });
      const revRm = load().revision;
      await untilPage("rm seen", atRev(revRm));
      await click("#tab-history");
      const first = `document.querySelector("#hundo > li")`;
      check("the newest entry names its author and the revision it changed", await untilPage("act top", `${first}.dataset.rev === "${revRm - 1}" && ${first}.querySelector(".arow .mut").textContent === ${JSON.stringify(t("by", "agent-x"))}`),
        await js(`${first}.textContent`));
      check("  the undo button of the third newest says it undoes three edits and whose they are (undo is sequential)",
        await js(`document.querySelectorAll("#hundo > li button.hu")[2].title`) === t("undoScope", 3, authorsText([[2, "agent-x"], [1, "you"]])), await js(`document.querySelectorAll("#hundo > li button.hu")[2].title`));
      await js(`${first}.querySelector(".aopen").click()`);
      const removed = `${first}.querySelector('.achanges li[data-kind="removed"][data-id="actb"]')`;
      check("  opened, it lists the removed clip with where it was", await untilPage("act removed", `!!${removed} && ${first}.querySelector(".aopen").getAttribute("aria-expanded") === "true"`, 15_000),
        await js(`${first}.textContent.slice(0, 300)`));
      const pics = await js(`(async function(){var im=[].slice.call(${first}.querySelectorAll(".acmp img")); await Promise.all(im.map(function(i){return i.decode().catch(function(){});}));
        var b=await Promise.all(im.map(function(i){return fetch(i.src).then(function(r){return r.arrayBuffer();});}));
        var same=b.length===2&&b[0].byteLength===b[1].byteLength&&new Uint8Array(b[0]).every(function(x,k){return x===new Uint8Array(b[1])[k];});
        return {n:im.length, ok:im.every(function(i){return i.naturalWidth>0;}), same:same, src:im.map(function(i){return i.getAttribute("src");}), alt:im.map(function(i){return i.alt;})};})()`);
      check("  and draws the picture before and after it at that time, each from its own revision, by the same renderer: they differ",
        pics.n === 2 && pics.ok && !pics.same && pics.src[0].endsWith("revision=" + (revRm - 1)) && pics.src[1].endsWith("revision=" + revRm) && pics.alt[0] === t("actBefore", revRm - 1, "1.00"), { pics, topTrack });
      await js(`${removed}.querySelector(".ajump").click()`);
      check("  its jump puts the playhead where the removed clip was and marks the place on its track", await untilPage("jumped", `!!$("flash") && $("flash").dataset.kind === "removed" && $("flash").dataset.id === "actb"`)
        && Math.abs(await nowT() - 1) < 0.02, [await nowT(), await js(`$("flash") && $("flash").outerHTML`)]);
      const total = readdirSync(join(dir, ".agentcut", "history", "undo")).length, shown = Math.min(20, total);
      check("  past the newest 20 the list says how many edits it does not show and the cap", total > 20
        ? await js(`$("hlimit") && $("hlimit").textContent`) === t("histShown", shown, total, MAX_HISTORY) : !(await js(`!!$("hlimit")`)), { total, text: await js(`$("hlimit") && $("hlimit").textContent`) });
      // the agent at work: the status line and the History say so while it runs
      const bin = join(tmp, "act-chat-bin"), PATH = process.env.PATH;
      fakeBin(bin, "claude", `await new Promise((r) => setTimeout(r, 1500));
process.stdout.write(${JSON.stringify([{ type: "system", subtype: "init", session_id: "a1" }, { type: "result", subtype: "success", session_id: "a1", result: "ok" }].map((x) => JSON.stringify(x) + "\n").join(""))});`);
      process.env.PATH = `${bin}${delimiter}${PATH}`;
      try {
        await js(`fetch("/api/chat", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({message:"tidy", cli:"claude", review:false})})`);
        check("while the chat agent runs, the status line and the History say the agent is editing", await untilPage("agent busy", `!!document.querySelector('#wstatus [data-state="agent"]') && !!$("agentbusy")`, 5000),
          await js(`$("wstatus").textContent`));
        check("  and both stop saying it when it ends", await untilPage("agent done", `!document.querySelector('#wstatus [data-state="agent"]') && !$("agentbusy")`, 15_000), await js(`$("wstatus").textContent`));
      } finally { process.env.PATH = PATH; }
      // review -> seek -> fix -> export, from the History's links
      await applyLatest(dir, [{ op: "add_clip", track: "text", text: "Bad", at: 2, duration: 0.5, id: "actr", opacity: 2 }], { author: "agent-x", allowInvalid: true });
      const bad = await api.info(dir, "json");
      check("an agent's invalid edit: the History's export link says export is blocked by its errors, and the review link that the last review is stale",
        await untilPage("blocked", `${atRev(bad.revision)} && $("act-export").textContent === ${JSON.stringify(t("readyBlocked", bad.errors))} && $("act-review").textContent.indexOf(${JSON.stringify(t("revStale", 0).split("(")[0])}) === 0`),
        await js(`[$("act-export").textContent, $("act-review").textContent]`));
      await click("#act-export");
      const issue = `document.querySelector('#issuelist li[data-level="error"]')`;
      check("  the blocked link opens the review with the errors listed", await untilPage("issues", `!!$("review") && !!${issue} && ${issue}.textContent.indexOf("actr") >= 0`), await js(`$("review") && $("review").textContent.slice(0, 300)`));
      await js(`${issue}.click()`);
      check("  an error seeks to its clip and selects it", await untilPage("issue sel", `$("selinfo").textContent.indexOf("actr on ") === 0`) && Math.abs(await nowT() - 2) < 0.02, [await js(`$("selinfo").textContent`), await nowT()]);
      check("  the stale review offers to run again on the current revision", await untilPage("rerun", `!!$("rerunreview") && $("rerunreview").textContent === ${JSON.stringify(t("rerunReview", bad.revision))}`), await js(`$("review").textContent.slice(0, 200)`));
      await js(`(function(){var o=$("ops"); __set(o, JSON.stringify([{op:"update_clip",id:"actr",set:{opacity:1}}])); $("applyo").click();})()`);
      await untilFile((tl) => clipIn(tl, "actr")?.opacity === 1);
      await untilPage("fix seen", atRev(load().revision)); // the issues listed above the button change with it
      const fixed = await api.info(dir, "json");
      const ready = fixed.errors ? t("readyBlocked", fixed.errors) : fixed.warnings ? t("readyWarn", fixed.warnings) : t("readyOk");
      await click("#rerunreview");
      check("  fixed and reviewed again: the review is for the current revision and nothing offers a rerun", await untilPage("rerun done", `$("reviewfor").textContent.indexOf(${JSON.stringify(t("forRevision", fixed.revision))}) >= 0 && !$("rerunreview")`, 60_000),
        await js(`$("reviewfor") && $("reviewfor").textContent`));
      await click("#tab-history");
      check("  and the History's export link reads ready and opens the export dialog", await untilPage("ready", `$("act-export").textContent === ${JSON.stringify(ready)}`) && (await click("#act-export"), await untilPage("export open", `$("export").open`)),
        await js(`[$("act-export").textContent, !!($("export") && $("export").open)]`));
      await press("Escape", "Escape", 27);
      await untilPage("export closed", `!$("export").open`);
      await applyLatest(dir, [{ op: "remove_clip", id: "actr" }]);
      await untilPage("actr gone", atRev(load().revision));
    }
    await click("#tab-media");
  }
  // The workspace: three dividers (drag, keys, double-click), panels shown or hidden, two focus modes, all kept in this browser only; and the status line
  // in the header, which tells saving from saved, a refused (conflict) or failed write, a dropped stream and what the preview does, each with its way out.
  console.log("workspace layout and status");
  {
    const W = (id: string) => `Math.round($(${JSON.stringify(id)}).getBoundingClientRect().width)`, H = (id: string) => `Math.round($(${JSON.stringify(id)}).getBoundingClientRect().height)`;
    const state = `(document.querySelector("#wstatus [data-state]") || {}).dataset?.state`, stateIs = (s: string) => `!!document.querySelector('#wstatus [data-state="${s}"]')`;
    const stored = `localStorage.getItem("agentcut.layout")`;
    const centre = (id: string) => js(`(function(){var r=$(${JSON.stringify(id)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    const drag = async (id: string, dx: number, dy: number) => {
      const c = await centre(id), m = (type: string, x: number, y: number) => page("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
      await m("mouseMoved", c.x, c.y); await m("mousePressed", c.x, c.y);
      for (let i = 1; i <= 5; i++) await m("mouseMoved", c.x + dx * i / 5, c.y + dy * i / 5);
      await m("mouseReleased", c.x + dx, c.y + dy);
    };
    await viewport(1440);
    await js(`localStorage.removeItem("agentcut.layout")`); await reload();
    await untilPage("fresh layout", `${atRev(load().revision)} && !!$("div-rw")`);
    const fileBefore = readFileSync(join(dir, "project.json"), "utf8"), side0 = await js(W("side")), viewer0 = await js(W("viewer"));
    await drag("div-rw", -100, 0);
    const afterDrag = await js(`[${W("side")}, ${W("viewer")}, ${stored}]`);
    check("dragging the inspector's divider 100 px left widens the inspector by 100 px and the viewer gives that room",
      afterDrag[0] === side0 + 100 && afterDrag[1] === viewer0 - 100, { side0, viewer0, afterDrag });
    check("  the arrangement is kept by this browser only: its storage has the width, project.json is unchanged",
      JSON.parse(afterDrag[2] || "{}").rw === side0 + 100 && readFileSync(join(dir, "project.json"), "utf8") === fileBefore, afterDrag[2]);
    const tl0 = await js(H("tl"));
    await js(`$("div-th").focus()`);
    await press("ArrowUp", "ArrowUp", 38);
    await press("ArrowUp", "ArrowUp", 38, undefined, 8);
    const keyed = await js(`[${H("tl")}, $("div-th").getAttribute("role"), +$("div-th").getAttribute("aria-valuenow"), $("div-th").getAttribute("aria-label"), document.activeElement === $("div-th")]`);
    check("the timeline's divider is a named, focusable separator: Up grows the timeline 10 px, Shift+Up 50 px, and its value follows",
      keyed[0] === tl0 + 60 && keyed[1] === "separator" && keyed[2] === keyed[0] && keyed[3] === t("resizeTimeline") && keyed[4], { tl0, keyed });
    await SPACE(); await sleep(300);
    check("  Space on the divider does not start playback", await js(`$("play").textContent === ${JSON.stringify(t("play"))} && $("video").style.display === "none"`), await js(`$("play").textContent`));
    await press("Home", "Home", 36);
    check("  Home takes it to its smallest height", await untilPage("home", `${H("tl")} === +$("div-th").getAttribute("aria-valuemin")`), await js(`[${H("tl")}, $("div-th").getAttribute("aria-valuemin")]`));
    await press("ArrowUp", "ArrowUp", 38, undefined, 8);
    const kept = await js(`[${W("side")}, ${H("tl")}]`);
    await reload();
    await untilPage("reloaded layout", `${atRev(load().revision)} && !!$("div-rw")`);
    check("a reload keeps the inspector's width and the timeline's height", await untilPage("kept", `${W("side")} === ${kept[0]} && ${H("tl")} === ${kept[1]}`), { kept, now: await js(`[${W("side")}, ${H("tl")}]`) });
    await click("#div-rw", { count: 2 });
    check("double-clicking the inspector's divider puts its width back to the default", await untilPage("dbl reset", `${W("side")} === ${side0}`), await js(W("side")));
    await js(`$("div-lw").focus()`); await ENTER();
    check("Enter on the tools divider hides the tools panel (the rail stays) and its button shows it hidden",
      await untilPage("left hidden", `${W("left")} === 60 && $("lay-left").getAttribute("aria-pressed") === "false" && !$("lpanel").getBoundingClientRect().width`), await js(`[${W("left")}, $("lay-left").getAttribute("aria-pressed")]`));
    await click("#tab-history");
    check("  picking a tool on the rail shows the panel again", await untilPage("left back", `${W("left")} > 60 && $("lay-left").getAttribute("aria-pressed") === "true" && $("history").getBoundingClientRect().width > 0`), await js(W("left")));
    await click("#tab-media");
    await click("#lay-right");
    check("the inspector's button hides the inspector and the viewer takes its room", await untilPage("right hidden", `!$("side").getBoundingClientRect().width && ${W("viewer")} > ${viewer0}`), await js(`[${W("side")}, ${W("viewer")}]`));
    await click("#lay-right");
    await untilPage("right back", `${W("side")} === ${side0}`);
    await click("#focus-viewer");
    check("viewer focus hides the tools panel, the inspector and the timeline's lanes; the stored layout is unchanged",
      await untilPage("viewer focus", `$("app").dataset.focus === "viewer" && ${W("left")} === 60 && !$("side").getBoundingClientRect().width && !$("scroll").getBoundingClientRect().height && $("focus-viewer").getAttribute("aria-pressed") === "true"`)
      && JSON.parse(await js(stored) || "{}").right !== false, await js(`[$("app").dataset.focus, ${W("left")}, ${W("side")}, ${stored}]`));
    await js(`document.activeElement.blur()`);
    await press("Escape", "Escape", 27);
    check("  Escape leaves it and the panels come back", await untilPage("viewer focus off", `!$("app").dataset.focus && ${W("side")} === ${side0} && ${W("viewer")} === ${viewer0}`), await js(`[$("app").dataset.focus, ${W("side")}, ${W("viewer")}]`));
    await click("#focus-tl");
    check("timeline focus gives the timeline all the height but the viewer's 200 px", await untilPage("timeline focus", `$("app").dataset.focus === "timeline" && ${H("viewer")} >= 199 && ${H("viewer")} <= 202 && ${H("tl")} > ${kept[1]}`), await js(`[${H("viewer")}, ${H("tl")}]`));
    await click("#focus-tl");
    await untilPage("timeline focus off", `!$("app").dataset.focus`);
    await click("#lay-reset");
    check("Reset layout forgets this browser's arrangement and shows the defaults", await untilPage("layout reset", `${stored} === null && ${W("side")} === ${side0} && ${H("tl")} === ${tl0}`), await js(`[${stored}, ${W("side")}, ${H("tl")}]`));
    // a layout stored in a wide window, opened in a small one: the viewer keeps 400 x 200 px, nothing leaves the window, and Reset layout is on screen
    await js(`localStorage.setItem("agentcut.layout", JSON.stringify({ lw: 520, rw: 560, th: 900, left: true, right: true, tl: true }))`);
    await viewport(800, 600); await reload();
    await untilPage("small window", `${atRev(load().revision)} && !!$("div-rw")`);
    const small = await js(`(function(){var r=$("lay-reset").getBoundingClientRect(); return { viewer: ${W("viewer")}, viewerH: ${H("viewer")}, sw: document.documentElement.scrollWidth, iw: innerWidth, reset: r.right <= innerWidth && r.bottom <= innerHeight && r.width > 0, tl: ${H("tl")} }})()`);
    check("a large layout opened in an 800 x 600 window keeps the viewer at least 400 x 200 px inside the window, with Reset layout on screen",
      small.viewer >= 400 && small.viewerH >= 199 && small.sw <= small.iw && small.reset && small.tl > 100, small);
    await click("#lay-reset");
    await untilPage("small reset", `${stored} === null`);
    await viewport(1440);
    await untilPage("wide again", `${W("side")} === ${side0}`);

    // the status line
    await untilPage("saved", `${atRev(load().revision)} && ${stateIs("saved")}`);
    check("the status says Saved, and its title names the revision", await js(`$("wstatus").textContent.indexOf(${JSON.stringify(t("stSaved"))}) === 0 && document.querySelector('#wstatus [data-state="saved"]').title.indexOf("revision ${load().revision}") > 0`), await js(`$("wstatus").textContent`));
    await lang("vi");
    check("  in Vietnamese too", await untilPage("vi saved", `$("wstatus").textContent.indexOf("Đã lưu") === 0`), await js(`$("wstatus").textContent`));
    await lang("en");
    // an edit held on its way: the line says Saving until the server answers
    await js(`(function(){ var f = window.fetch; window.__realFetch = f; window.__hold = new Promise(function (r) { window.__release = r; });
      window.fetch = function (u, o) { if (String(u) === "/api/ops" && window.__hold) return window.__hold.then(function () { return f(u, o); }); return f.apply(this, arguments); }; })()`);
    const revS = load().revision;
    await opsBox(JSON.stringify([{ op: "add_marker", t: 1.11, label: "held" }]));
    check("while an edit is on its way the status says Saving", await untilPage("saving", stateIs("saving")), await js(state));
    await js(`window.__release()`);
    check("  and Saved once it is written", await untilPage("saved again", `${stateIs("saved")} && ${atRev(revS + 1)}`) && load().revision === revS + 1, await js(state));
    await js(`window.fetch = window.__realFetch; window.__hold = null`);
    await opsBox(JSON.stringify([{ op: "no_such_op" }]));
    check("a refused edit says Not saved with a Details action", await untilPage("failed", `${stateIs("failed")} && !!$("st-details")`), await js(state));
    await js(`$("msg").className = ""`);
    await click("#st-details");
    check("  Details shows the server's error", await untilPage("details", `$("msg").className === "err" && $("msg").textContent.indexOf("no_such_op") >= 0`), await js(`$("msg").textContent`));
    // a stale page: its edit is a conflict, the line offers Reload, and Reload shows the project as it is
    await js(`window.__es.forEach(function (e) { e.close(); })`);
    const revC = load().revision;
    await applyLatest(dir, [{ op: "add_marker", t: 1.22, label: "elsewhere" }]);
    await opsBox(JSON.stringify([{ op: "add_marker", t: 1.33, label: "stale" }]));
    check("an edit from a stale page says Not saved: changed elsewhere, with Reload", await untilPage("conflict", `${stateIs("conflict")} && !!$("st-reload")`), await js(state));
    check("  and nothing from the page was written", load().revision === revC + 1 && !(load().markers ?? []).some((m: any) => m.label === "stale"), load().markers);
    await click("#st-reload");
    check("  Reload shows the project as it is and the status is Saved again", await untilPage("reloaded state", `${atRev(revC + 1)} && ${stateIs("saved")}`), await js(`[$("rev").textContent, ${state}]`));
    await reload(); // the stream closed above: a reload follows the project again
    await untilPage("following again", `${atRev(load().revision)} && ${stateIs("saved")}`);
    // the server drops the stream: the line says Reconnecting with a Reconnect action; an edit made meanwhile shows once it is back
    ui.server.closeAllConnections();
    check("a dropped event stream says Reconnecting, with Reconnect", await untilPage("reconnecting", `${stateIs("reconnecting")} && !!$("st-reconnect")`), await js(state));
    await applyLatest(dir, [{ op: "add_marker", t: 1.44, label: "meanwhile" }]);
    await js(`$("st-reconnect")?.click()`); // the browser may have reconnected by itself already: either way the page follows the project again
    check("  Reconnect follows the project again: Saved, at the revision written meanwhile", await untilPage("reconnected", `${stateIs("saved")} && ${atRev(load().revision)}`, 10_000), await js(`[${state}, $("rev").textContent]`));
    // a write with no answer may have been saved or not: the line says Not confirmed with Reload, never that nothing was saved, and the page reads the
    // project again (here its stream is closed, so only that read can show the edit). Nothing is sent again by itself.
    await js(`(function(){ var f = window.fetch; window.__realFetch = f; window.__opsSent = 0;
      window.fetch = function (u, o) { if (String(u) === "/api/ops") { window.__opsSent++; return f.apply(this, arguments).then(function () { throw new TypeError("Failed to fetch"); }); } return f.apply(this, arguments); }; })()`);
    await js(`window.__es.at(-1).close()`);
    const revO = load().revision;
    await opsBox(JSON.stringify([{ op: "add_marker", t: 1.55, label: "answer lost" }]));
    check("an edit saved whose answer was lost says Not confirmed with Reload (not that nothing was saved), and the page shows the revision it made, sent once",
      await untilPage("unconfirmed write", `${stateIs("unconfirmed")} && !!$("st-reload") && $("msg").textContent.indexOf("may or may not have been saved") >= 0 && $("msg").textContent.indexOf("nothing was saved") < 0 && ${atRev(revO + 1)}`)
      && load().revision === revO + 1 && await js(`window.__opsSent`) === 1, await js(`[${state}, $("msg").textContent, $("rev").textContent, window.__opsSent]`));
    await js(`window.fetch = function (u, o) { if (String(u) === "/api/ops") return Promise.reject(new TypeError("Failed to fetch")); return window.__realFetch.apply(this, arguments); }`);
    await opsBox(JSON.stringify([{ op: "add_marker", t: 1.6, label: "never sent" }]));
    check("  one that never reached the server says the same, and the page still shows the project as saved", await untilPage("unsent write", `${stateIs("unconfirmed")} && ${atRev(revO + 1)}`) && load().revision === revO + 1,
      await js(`[${state}, $("msg").textContent]`));
    await js(`window.fetch = window.__realFetch`);
    await click("#st-reload");
    await untilPage("clean", stateIs("saved"));
    await reload(); // the stream closed above: a reload follows the project again
    await untilPage("following again", `${atRev(load().revision)} && ${stateIs("saved")}`);
    await applyLatest(dir, [{ op: "clear_markers", match: "answer lost" }]);
    await untilPage("marker gone", atRev(load().revision));
    // the preview half of the line: a frame that takes long says Updating preview; a failed one says so with Retry, and Retry asks again
    await js(`(function(){ var f = window.fetch; window.__realFetch = f; window.__hold = new Promise(function (r) { window.__release = r; });
      window.fetch = function (u, o) { if (String(u).indexOf("/api/frame") === 0 && window.__hold) return window.__hold.then(function () { return f(u, o); }); return f.apply(this, arguments); }; })()`);
    await seekTo(0.5);
    check("a frame that has not come after 400 ms says Updating preview", await untilPage("preview busy", stateIs("preview")), await js(`$("wstatus").textContent`));
    await js(`window.__release(); window.__hold = null`);
    check("  and the line goes back to Saved alone once the picture is shown", await untilPage("preview idle", `!document.querySelector('#wstatus [data-state="preview"]') && document.querySelectorAll("#wstatus [data-state]").length === 1`), await js(`$("wstatus").textContent`));
    await js(`window.fetch = function (u, o) { if (String(u).indexOf("/api/frame") === 0) return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: "render_failed", message: "the frame could not be drawn" } }), { status: 500 })); return window.__realFetch.apply(this, arguments); }`);
    await seekTo(0.7);
    check("a frame the server could not draw says Preview failed, with Retry", await untilPage("preview failed", `${stateIs("preview-failed")} && !!$("st-retryPreview")`), await js(`$("wstatus").textContent`));
    await js(`window.fetch = window.__realFetch`);
    await click("#st-retryPreview");
    check("  Retry asks again and the picture comes back", await untilPage("preview retried", `!document.querySelector('#wstatus [data-state="preview-failed"]') && !$("frame").classList.contains("none")`), await js(`$("wstatus").textContent`));
    await applyLatest(dir, [{ op: "clear_markers" }]);
    await untilPage("markers cleared", atRev(load().revision));
  }
  // The task center: this page's background jobs with progress, outcome and their controls. An export cancelled while its checks run keeps its file;
  // a job another page started shows without a Cancel; a Play is left with Stop, never cancelled; after the stream comes back the page catches up.
  console.log("task center");
  {
    const bin = join(tmp, "task-bin"), mark = join(tmp, "task-qa.mark"), R = join(dir, "renders"), files = () => (existsSync(R) ? readdirSync(R) : []);
    fakeBin(bin, "ffmpeg", `${ARGS}if (args.join(" ").includes("freezedetect")) { fs.writeFileSync(${JSON.stringify(mark)}, ""); setTimeout(() => {}, 60000); }
else ${passThrough(realBin("ffmpeg"))}`);
    const was = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${was}`;
    try {
      const before = files();
      await js(`(function(){ var f = window.fetch; window.__cancels = []; window.fetch = function (u, o) { if (String(u).slice(-7) === "/cancel") window.__cancels.push(String(u)); return f.apply(this, arguments); }; })()`);
      await click("#render");
      check("a quick render is a running task: the header counts it", await untilPage("task counted", `$("tasksb").textContent.indexOf(${JSON.stringify(t("tasksRunning", 1))}) >= 0`), await js(`$("tasksb").textContent`));
      await click("#tasksb");
      check("  the task center lists it as this page's export, with progress and Cancel", await untilPage("task row", `!!document.querySelector('#tasklist .task[data-kind="export"][data-status="running"] .tcancel') && !!document.querySelector('#tasklist .task[data-kind="export"] [role="progressbar"]')`),
        await js(`$("taskpanel")?.outerHTML.slice(0, 600)`));
      check("  its checks are under way (held)", await until(() => existsSync(mark), 60_000), files());
      await click("#tasklist .tcancel");
      check("cancel while the checks run: the export ends done, keeps its file, and the row says the checks were skipped",
        await untilPage("cancel kept", `!!document.querySelector('#tasklist .task[data-kind="export"][data-status="done"] a.tfile') && document.querySelector('#tasklist .task[data-kind="export"] .tstate').textContent === ${JSON.stringify(t("taskDoneKept"))}`, 30_000)
        && files().filter((f) => !before.includes(f) && f.endsWith(".mp4") && !f.includes(".part-")).length === 1 && !files().some((f) => f.includes(".part-")),
        { files: files(), row: await js(`$("taskpanel")?.textContent`) });
      check("  the viewer's output panel offers the same file, and the counter is back to Tasks", await js(`!!document.querySelector("#out a[download]") && $("tasksb").textContent.indexOf(${JSON.stringify(t("tasks"))}) >= 0 && $("tasksb").textContent.indexOf("(") < 0`));
      // a late event for a task that ended changes nothing
      const doneId = await js(`document.querySelector('#tasklist .task[data-kind="export"]').dataset.id`);
      await js(`window.__es.at(-1).dispatchEvent(new MessageEvent("job", { data: JSON.stringify({ id: ${JSON.stringify(doneId)}, kind: "export", status: "running", progress: 0.3 }) }))`);
      await sleep(200);
      check("  a late running event for it leaves the row done", await js(`document.querySelector('#tasklist .task[data-id="${doneId}"]').dataset.status === "done" && !document.querySelector("#tasklist .tcancel")`));
      // another page's export: shown while it runs, with no Cancel; it goes when it ends
      rmSync(mark, { force: true });
      const other = (await (await fetch(ui.url + "api/render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ draft: true }) })).json()) as any;
      check("an export another page started shows as another window's, with no Cancel or Retry", await untilPage("other row", `!!document.querySelector('#tasklist .task[data-id="${other.id}"][data-status="running"]') && !document.querySelector('#tasklist .task[data-id="${other.id}"] button.tcancel, #tasklist .task[data-id="${other.id}"] button.tretry')
        && document.querySelector('#tasklist .task[data-id="${other.id}"]').textContent.indexOf(${JSON.stringify(t("taskOther"))}) >= 0`, 20_000), await js(`$("taskpanel")?.textContent`));
      await until(() => existsSync(mark), 60_000);
      // the stream drops while it runs and its end is sent to nobody here: after Reconnect the page catches up, and the ended job leaves the list
      await js(`(function(){ var e = window.__es.at(-1); e.close(); e.dispatchEvent(new Event("error")); })()`);
      await untilPage("offline", `!!$("st-reconnect")`);
      const oc = (await (await fetch(ui.url + `api/jobs/${other.id}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as any;
      check("  (the other page cancels it during its checks: done, file kept)", oc.status === "done" && existsSync(oc.result?.output ?? ""), oc);
      await click("#st-reconnect");
      check("  after Reconnect the page catches up: the other page's ended job is gone from the list, this page's done export stays",
        await untilPage("caught up", `!document.querySelector('#tasklist .task[data-id="${other.id}"]') && !!document.querySelector('#tasklist .task[data-id="${doneId}"][data-status="done"]')`, 10_000), await js(`$("taskpanel")?.textContent`));
      check("  this page sent one cancel, for its own export only", await js(`window.__cancels.length === 1 && window.__cancels[0].indexOf(${JSON.stringify(doneId)}) >= 0`), await js(`window.__cancels`));
      if (!(await js(`$("taskpanel").checkVisibility()`))) await click("#tasksb"); // Reconnect, outside the panel, closed it
      await click("#tasklist .task[data-id='" + doneId + "'] .tdismiss");
      check("  Dismiss removes an ended task", await untilPage("dismissed", `!document.querySelector('#tasklist .task[data-id="${doneId}"]')`));
    } finally { process.env.PATH = was; rmSync(mark, { force: true }); }
    await press("Escape", "Escape", 27);
    await untilPage("tasks closed", `!$("taskpanel").checkVisibility()`);
    // a Play is this page's task while it plays, offered Stop, never Cancel: Stop leaves it and sends no cancel
    await js(`document.activeElement.blur(); window.__pauseAfterPlay = false`);
    await click("#play");
    await untilPage("playing", `$("play").textContent !== ${JSON.stringify(t("play"))}`, 30_000);
    await click("#tasksb");
    const playRow = await untilPage("play row", `!!document.querySelector('#tasklist .task[data-kind="play"] .tstop') && !document.querySelector('#tasklist .task[data-kind="play"] .tcancel')`, 30_000);
    await click("#tasklist .tstop");
    check("a Play shows as a task with Stop and no Cancel; Stop ends it here, leaves the list, and sends no cancel",
      playRow && await untilPage("play left", `!document.querySelector('#tasklist .task[data-kind="play"]') && $("play").textContent === ${JSON.stringify(t("play"))}`) && await js(`window.__cancels.length === 1`),
      await js(`[$("taskpanel")?.textContent, $("play").textContent, window.__cancels]`));
    await press("Escape", "Escape", 27);
    await untilPage("tasks closed", `!$("taskpanel").checkVisibility()`);
    // Storage in the task center: the sizes by owner, a preview of what Clean up removes, then the removal; the person's files stay
    const stale = join(dir, "previews", "storage-old.jpg");
    writeFileSync(stale, Buffer.alloc(30_000));
    const mediaBefore = readdirSync(join(dir, "media")).length, rendersBefore = readdirSync(join(dir, "renders")).length;
    await click("#tasksb");
    const shown = await untilPage("storage shown", `!!$("sto-user") && !!$("sto-gen") && !!$("sto-preview") && !$("sto-preview").disabled`);
    await click("#sto-preview");
    const planned = await untilPage("storage plan", `!!$("sto-clean") && /\\d/.test($("sto-clean").textContent)`);
    check("Storage in the task center shows the project's files by owner and previews what Clean up removes, removing nothing yet", shown && planned && existsSync(stale),
      await js(`$("storage") && $("storage").textContent`));
    // Clean up of what every project shares: its own button, the same two steps; the first row's plan is not touched by it
    const lut = join(process.env.AGENTCUT_CACHE!, "luts", "a".repeat(64) + ".cube"), theirs = join(process.env.AGENTCUT_CACHE!, "luts", "my-look.cube");
    mkdirSync(join(lut, ".."), { recursive: true }); writeFileSync(lut, Buffer.alloc(20_000)); writeFileSync(theirs, "mine");
    const quiet = await js(`!$("sto-large")`), large = join(dir, ".agentcut", "cache", "matte-0123456789abcdef0123.mov");
    mkdirSync(join(large, ".."), { recursive: true }); writeFileSync(large, ""); truncateSync(large, 5 * (1 << 30) + 1); // takes no room on APFS
    await press("Escape", "Escape", 27); await untilPage("tasks closed", `!$("taskpanel").checkVisibility()`);
    await click("#tasksb");
    const sharedShown = await untilPage("shared storage shown", `!!$("sto-all-preview") && !window.__off("sto-all-preview")`);
    const says = await js(`$("storage").textContent`);
    check("Storage points out a project whose generated files pass 5 GB, and not a smaller one", quiet && await js(`!!$("sto-large") && $("sto-large").textContent`) === t("stoLarge", "5.0") && existsSync(large), says);
    rmSync(large);
    await click("#sto-all-preview");
    const sharedPlan = await untilPage("shared storage plan", `!!$("sto-all-clean") && /\\d/.test($("sto-all-clean").textContent)`);
    check("Storage has a Clean up of its own for what every project shares: it says so, and previews first, removing nothing yet", sharedShown && sharedPlan && says.includes(t("stoSharedNote")) && existsSync(lut) && existsSync(stale), says);
    await click("#sto-all-clean");
    check("  then it removes the HDR LUT, and neither the project's files nor a file AgentCut did not make", await untilPage("shared storage cleaned", `!!$("sto-all-preview") && window.__off("sto-all-preview")`)
      && !existsSync(lut) && existsSync(theirs) && existsSync(stale), await js(`[$("msg").textContent, $("storage").textContent]`));
    rmSync(theirs, { force: true });
    if (!(await js(`!!$("sto-clean")`))) { await click("#sto-preview"); await untilPage("storage plan again", `!!$("sto-clean")`); }
    await click("#sto-clean");
    check("  Clean up removes the files AgentCut made that nothing uses now, says how much, and leaves media and exports", await untilPage("storage cleaned", `!!$("sto-preview") && $("msg").textContent.indexOf(${JSON.stringify(t("stoCleaned", 9, "").split("9")[0])}) === 0`)
      && !existsSync(stale) && readdirSync(join(dir, "media")).length === mediaBefore && readdirSync(join(dir, "renders")).length === rendersBefore, await js(`[$("msg").textContent, $("storage").textContent]`));
    // a media file away: Storage says which, in both languages
    const away = join(dir, "media", readdirSync(join(dir, "media"))[0]);
    await press("Escape", "Escape", 27); await untilPage("tasks closed", `!$("taskpanel").checkVisibility()`);
    renameSync(away, away + ".away");
    try {
      await click("#tasksb");
      const named = await untilPage("missing media named", `!!$("sto-missing") && $("sto-missing").textContent.includes(${JSON.stringify(away)})`);
      await shot("storage-missing");
      check("Storage names a media file that is away", named, await js(`$("storage").textContent`));
    } finally { renameSync(away + ".away", away); }
    await press("Escape", "Escape", 27);
    await untilPage("tasks closed", `!$("taskpanel").checkVisibility()`);
  }
  // Review regressions on a page of its own (a project and server of its own): a chat send in a review mode the page did not see is refused and the page
  // shows the mode as it is (a late answer does not undo newer news); a prepare Retry asks for download consent again, also for a changed model; in and
  // out marks past a shortened end; one export at a time whatever starts it; the jobs a reconnect catches up on are the ones waited on when it asked
  console.log("review regressions");
  {
    const rrDir = join(tmp, "rr");
    api.create(rrDir, { preset: "square" });
    await applyLatest(rrDir, [{ op: "add_clip", track: "main", type: "color", color: "red", duration: 10, id: "long" }]);
    const rr = await startUi(rrDir, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => { const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(expr + ": " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
    const onUntil = async (what: string, expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } console.log("    (timed out waiting for " + what + ")"); await dumpTrace("rr " + what, sid, rr.url); return false; };
    const key = async (k: string, code: string, vk: number) => { for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" ? { text: k } : {}) }, sid); };
    const rrLoad = () => JSON.parse(readFileSync(join(rrDir, "project.json"), "utf8"));
    const rrAt = () => onUntil("rr revision", `$("rev").textContent.indexOf("rev ${rrLoad().revision} ") === 0`);
    const post = (path: string, body: unknown) => fetch(rr.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as any);
    const bin = join(tmp, "rr-bin"), held = join(tmp, "rr-held"), runs = join(tmp, "rr-claude.runs"), PATH = process.env.PATH;
    // a stand-in agent CLI that only counts its runs; ffmpeg waits while held exists, so a render (export or Play) keeps running
    fakeBin(bin, "claude", `${ARGS}fs.appendFileSync(${JSON.stringify(runs)}, "run\n"); fs.readFileSync(0);`);
    fakeBin(bin, "ffmpeg", `${ARGS}while (fs.existsSync(${JSON.stringify(held)})) await new Promise((r) => setTimeout(r, 50));
${passThrough(realBin("ffmpeg"))}`);
    process.env.PATH = `${bin}${delimiter}${PATH}`;
    const realFetch = globalThis.fetch, asked: string[] = [];
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(function () {
        window.$ = function (id) { return document.getElementById(id); };
        var ES = window.EventSource; window.__es = [];
        window.EventSource = function (u, o) { var e = new ES(u, o); window.__es.push(e); window.__trace = window.__trace || []; ["open","error","state","job","proposal","chatmode","chat"].forEach(function (n) { e.addEventListener(n, function (m) { var x = ""; try { var d = JSON.parse(m.data); x = n === "state" ? d.revision : n === "job" ? d.kind + ":" + d.status : n === "proposal" ? "seq" + d.seq + ":" + (d.proposal ? d.proposal.id : "null") : n === "chatmode" ? "busy=" + d.busy + " seq" + d.seq : n === "chat" ? d.kind : ""; } catch (_) {} window.__trace.push([Math.round(performance.now()), "sse-" + n, x]); }); }); return e; };
        var f = window.fetch; window.__renders = []; window.__plays = []; window.__preps = []; window.__hold = {};
        window.fetch = function (u, o) {
          var s = String(u);
          if (s === "/api/render") { var b = JSON.parse(o.body); (b.play ? window.__plays : window.__renders).push(b); }
          if (s === "/api/prepare") window.__preps.push(JSON.parse(o.body));
          var r = f.apply(this, arguments), h = window.__hold[s];
          return h ? r.then(function (res) { return h.then(function () { return res; }); }) : r;
        };
      })()` }, sid);
      await cdp("Page.navigate", { url: rr.url }, sid);
      await rrAt();

      // A1: the page's stream is away while another page turns review on; its send names the mode it shows (off) and is refused, no run starts,
      // and the panel shows review on. Then a late answer to its own toggle does not undo a newer change it heard of
      await on(`$("tab-chat").click()`);
      await onUntil("chat panel", `!!document.querySelector("#cform2 textarea") && !!$("creview")`);
      await on(`window.__es.at(-1).close()`);
      const turnedOn = await post("api/chat/review", { on: true });
      await on(`(function(){var f=$("cform2"); var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; s.call(f.elements.msg, "edit it"); f.elements.msg.dispatchEvent(new Event("input", { bubbles: true })); f.requestSubmit();})()`);
      const resynced = await onUntil("mode resynced", `$("creview").checked && $("msg").textContent.indexOf("review mode is on now") >= 0`);
      await sleep(400);
      check("A1: a send from a page that missed a review-mode change is refused (conflict): no agent run starts, and the panel then shows the mode as it is",
        turnedOn.review === true && resynced && !existsSync(runs) && (await (await fetch(rr.url + "api/chat")).json() as any).busy === false, { msg: await on(`$("msg").textContent`), checked: await on(`$("creview").checked`), ran: existsSync(runs) });
      await reload(on, onUntil);
      await onUntil("tab bar", `!!$("tab-chat")`); // the reloaded page opens on its default tab, not the one it had
      await on(`$("tab-chat").click()`);
      await onUntil("reloaded chat", `!!$("creview") && $("creview").checked`);
      await on(`window.__hold["/api/chat/review"] = new Promise(function (r) { window.__releaseMode = r; }); true`); // a value, not the held promise: evaluate waits on a promise
      await on(`$("creview").click()`); // off, its answer held
      await sleep(300);
      await post("api/chat/review", { on: true }); // another page turns it on again: this page hears it on its stream
      await onUntil("newer mode heard", `$("creview").checked`);
      await on(`window.__releaseMode(); window.__hold["/api/chat/review"] = null`);
      await sleep(500);
      const serverMode = (await (await fetch(rr.url + "api/chat")).json() as any).review;
      check("  a toggle's answer that arrives after a newer change does not undo it: the panel shows what the server has (on)", serverMode === true && await on(`$("creview").checked`) === true,
        { serverMode, checked: await on(`$("creview").checked`) });
      await post("api/chat/review", { on: false });
      await onUntil("review off", `!$("creview").checked`);

      // A5: a prepare that failed after consent offers Retry, which asks again: the dialog opens with the model the project needs now (it changed), and nothing is fetched
      globalThis.fetch = (async (u: any, init?: any) => { if (/^https:\/\//.test(String(u))) { asked.push(String(u)); return new Response("no", { status: 404 }); } return realFetch(u, init); }) as typeof fetch;
      await applyLatest(rrDir, [{ op: "add_clip", track: "overlay", type: "color", color: "blue", duration: 1, id: "fg" }]);
      await applyLatest(rrDir, [{ op: "add_clip", track: "overlay", src: join(media, "a.mp4"), duration: 1, id: "rbx", at: 2 }, { op: "remove_background", id: "rbx", model: "silueta" }]);
      await rrAt();
      await on(`$("prepare").style.display = ""; $("prepare").click()`);
      await onUntil("consent", `$("consent").open && $("clist").textContent.indexOf("silueta") >= 0`);
      await on(`$("cgo").click()`);
      const failedDl = await onUntil("download failed", `$("msg").textContent.indexOf("model_download_failed") >= 0 || $("msg").textContent.indexOf("404") >= 0`, 20_000);
      await applyLatest(rrDir, [{ op: "remove_background", id: "rbx", model: "isnet-general-use" }]);
      await rrAt();
      await on(`$("tasksb").click()`);
      await onUntil("retry offered", `!!document.querySelector('#tasklist .task[data-kind="prepare"][data-status="failed"] .tretry')`);
      await on(`document.querySelector('#tasklist .task[data-kind="prepare"] .tretry').click()`);
      const askedAgain = await onUntil("consent again", `$("consent").open && $("clist").textContent.indexOf("isnet-general-use") >= 0`);
      const stale = await post("api/prepare", { allow_download: ["silueta"] });
      await sleep(800);
      check("A5: Retry of a prepare that had download consent asks again (no flag sent), and the dialog names the model the project needs now; a stale consent fetches nothing",
        failedDl && askedAgain && JSON.stringify(await on(`window.__preps`)) === '[{},{"allow_download":["silueta"]},{}]' && asked.length === 1 && /silueta/.test(asked[0]) && !!stale.id,
        { preps: await on(`window.__preps`), asked, stale });
      for (const height of [600, 420]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height, deviceScaleFactor: 1, mobile: false }, sid);
        check(`  the consent dialog cuts nothing off in a window ${height} px high`, await onUntil("uncut", uncut("consent"), 5_000));
      }
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await on(`$("cno").click()`);
      globalThis.fetch = realFetch;
      await applyLatest(rrDir, [{ op: "remove_clip", id: "rbx" }, { op: "remove_clip", id: "fg" }]);
      await rrAt();

      // U4: In at 8, the timeline shortened to 5: the in mark goes; Play from the start asks for 0..5, and the export dialog has no range past the end
      await on(`document.activeElement.blur(); $("scroll").scrollLeft = 0`);
      const rb = await on(`(function(){var r=$("ruler").getBoundingClientRect();return {x:r.left,y:r.top+r.height/2,pps:+$("zoom").getAttribute("aria-valuenow")}})()`);
      const seek = async (s: number) => { for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: rb.x + s * rb.pps, y: rb.y, button: "left", clickCount: 1 }, sid); };
      await seek(8);
      await key("i", "KeyI", 73);
      const marked = await onUntil("in at 8", `!!$("inout") && Math.abs(+$("inout").dataset.a - 8) < 0.05`);
      await applyLatest(rrDir, [{ op: "trim_clip", id: "long", duration: 5 }]);
      await rrAt();
      await seek(0);
      await on(`window.__plays = []; $("play").click()`);
      const played = await onUntil("play asked", `window.__plays.length === 1`);
      await on(`$("play").click()`);
      await on(`$("exportb").click()`);
      await onUntil("export dialog", `$("export").open`);
      const fields = await on(`[$("efrom").value, $("eto").value]`);
      check("U4: In at 8, then the timeline shortened to 5: the in mark goes, Play from the start asks for 0..5, the export dialog has no range past the end",
        marked && played && await on(`!$("inout") && Math.abs(window.__plays[0].start) < 1e-6 && Math.abs(window.__plays[0].end - 5) < 1e-3`) && fields[0] === "" && fields[1] === "",
        { plays: await on(`window.__plays`), fields, inout: await on(`$("inout") && $("inout").outerHTML`) });

      // U3: one export at a time: while one runs, an export started from the History's link is refused with the reason
      // (U4's Play, left unopened, is over first: held ffmpeg would keep it running into U1, which counts the running Plays)
      await until(async () => !((await (await fetch(rr.url + "api/jobs")).json()) as any).jobs.some((j: any) => j.kind === "play" && j.status === "running"), 30_000, 100);
      writeFileSync(held, "");
      await on(`$("ego").click()`);
      const running = await onUntil("export running", `window.__renders.length === 1 && !$("export").open`);
      await on(`$("tab-history").click()`);
      await onUntil("history", `!!$("act-export")`);
      await on(`$("act-export").click()`);
      const opened = await onUntil("dialog again", `$("export").open`);
      await on(`$("ego").click()`);
      await sleep(600);
      const exports = (await (await fetch(rr.url + "api/jobs")).json() as any).jobs.filter((j: any) => j.kind === "export" && j.status === "running");
      check("U3: an export started from the History's link while one runs is refused with the reason: one request, one export job",
        running && opened && await on(`window.__renders.length`) === 1 && exports.length === 1 && await on(`$("msg").textContent`) === t("cmdOff", t("exportBtn"), t("offBusy")),
        { renders: await on(`window.__renders`), exports: exports.length, msg: await on(`$("msg").textContent`) });

      // U1: the stream drops and comes back; the job list it asks for answers late, after this page started a Play: that Play is not declared lost
      await on(`window.__hold["/api/jobs"] = new Promise(function (r) { window.__releaseJobs = r; }); var e = window.__es.at(-1); e.close(); e.dispatchEvent(new Event("error")); true`);
      await onUntil("offline", `!!$("st-reconnect")`);
      const n0 = await on(`window.__es.length`);
      await on(`$("st-reconnect").click()`);
      await onUntil("reconnected", `window.__es.length > ${n0} && window.__es.at(-1).readyState === 1`);
      await sleep(300); // the list was asked for (held in the page)
      await seek(1); // from 1 s: U4 already rendered 0..5 at this revision, and a cached Play is done at once (nothing to wait on, nothing to lose)
      await on(`window.__plays = []; $("play").click()`);
      await onUntil("play started", `window.__plays.length === 1 && $("play").textContent !== "Play"`, 10_000);
      await sleep(500);
      const playing = ((await (await fetch(rr.url + "api/jobs")).json()) as any).jobs.filter((j: any) => j.kind === "play" && j.status === "running").length;
      await on(`window.__releaseJobs(); window.__hold["/api/jobs"] = null`);
      await sleep(800);
      check("U1: a Play this page started after its catch-up asked for the job list is not declared lost when the older list arrives without it",
        playing === 1 && !(await on(`$("msg").textContent`)).includes(t("jobLost")) && await on(`$("play").textContent !== "Play"`),
        { playing, plays: await on(`window.__plays`), msg: await on(`$("msg").textContent`), play: await on(`$("play").textContent`) });
      await on(`$("play").click()`);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(held, { force: true }); process.env.PATH = PATH;
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      rr.server.closeAllConnections?.();
      await new Promise((ok) => rr.server.close(ok));
    }
  }
  // The dashboard (`agentcut ui` on a folder of projects): cards for the projects; a click opens that project's editor in the same tab
  console.log("dashboard");
  {
    const { startDashboard } = await import("../src/ui.ts");
    const home = join(tmp, "projects");
    api.create(join(home, "one"), { preset: "square" });
    api.create(join(home, "two"), { preset: "reels" });
    const db = await startDashboard(home, { port: 0 });
    const { targetId: other } = await cdp("Target.createTarget", { url: "about:blank" });
    const sid = (await cdp("Target.attachToTarget", { targetId: other, flatten: true })).sessionId;
    const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
    const onUntil = async (expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
    try {
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.navigate", { url: db.url }, sid);
      check("the dashboard page shows a card per project", await onUntil(`[].map.call(document.querySelectorAll(".pcard"), function (c) { return c.dataset.project; }).sort().join() === "one,two"`), await on(`document.body.textContent.slice(0, 200)`));
      await on(`[].filter.call(document.querySelectorAll(".pcard"), function (c) { return c.dataset.project === "two"; })[0].querySelector(".popen").click()`);
      check("  clicking a card goes to that project's editor", await onUntil(`location.port !== "${db.port}" && !!document.getElementById("rev") && document.getElementById("rev").textContent.indexOf("rev 0") === 0 && document.getElementById("name").textContent === "two"`, 15_000),
        await on(`[location.href, document.getElementById("rev") && document.getElementById("rev").textContent, document.getElementById("name") && document.getElementById("name").textContent]`));
    } finally {
      await cdp("Target.closeTarget", { targetId: other }).catch(() => {});
      db.server.closeAllConnections?.();
      await new Promise((ok) => db.server.close(ok));
    }
  }
  // The chat panel (a stand-in claude): a message shows as sent, then the agent's text and its tool calls as they stream in
  console.log("chat panel");
  {
    const bin = join(tmp, "chat-bin"), lines = (...o: object[]) => JSON.stringify(o.map((x) => JSON.stringify(x) + "\n").join(""));
    fakeBin(bin, "claude", `process.stdout.write(${lines({ type: "system", subtype: "init", session_id: "s1" }, { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "mcp__agentcut__project_info", input: {} }] } })});
await new Promise((r) => setTimeout(r, 300));
process.stdout.write(${lines({ type: "user", message: { content: [{ type: "tool_result", content: "rev 1" }] } }, { type: "assistant", message: { content: [{ type: "text", text: "It is at rev 1." }] } }, { type: "result", subtype: "success", session_id: "s1", result: "ok" })});`);
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${PATH}`;
    try {
      await click("#tab-chat");
      await untilPage("chat panel", `!!document.querySelector("#cform2 textarea")`);
      await js(`(function(){var f=$("cform2"); __set(f.elements.msg, "what revision?"); f.requestSubmit();})()`);
      const log = `[].map.call($("clog").children, function (n) { return n.className + ":" + n.textContent; }).join("|")`;
      check("a chat message shows as sent, then the agent's text, tool call and result, and the end; Send is back", await untilPage("chat done", `${log}.indexOf("Done.") >= 0 && !__off("csend")`, 10_000)
        && /^cuser:what revision\?\|cbot:Looking\.\|ctool:→ project_info \{\}\|ctool:← rev 1\|cbot:It is at rev 1\.\|mut:Done\.$/.test(await js(log)), await js(`${log} + " / " + $("msg").textContent`));
    // review mode: the stand-in agent drives the real locked MCP server it was given; its batch waits in the panel until the person answers
    {
      const lines2 = (o: object) => "process.stdout.write(JSON.stringify(" + JSON.stringify(o).replace(/"@([\w.]+)@"/g, "$1") + ") + '\\n');";
      fakeBin(bin, "claude", `${ARGS}const msg = fs.readFileSync(0, "utf8");
const cfg = JSON.parse(fs.readFileSync(after("--mcp-config"), "utf8")).mcpServers.agentcut;
const ch = (await import("node:child_process")).spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ["pipe", "pipe", "inherit"] });
let buf = "", n = 0; const waits = new Map();
ch.stdout.on("data", (c) => { buf += c; for (let i; (i = buf.indexOf("\\n")) >= 0;) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); waits.get(m.id)?.(m); } catch { /* not a JSON-RPC line: the server logs nothing else there */ } } });
const rpc = (method, params) => new Promise((ok) => { const id = ++n; waits.set(id, ok); ch.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chat-agent", version: "1" } });
ch.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
const rev = JSON.parse((await rpc("tools/call", { name: "project_info", arguments: {} })).result.content[0].text).revision;
const ops = /say/.test(msg) ? [{ op: "add_voiceover", text: "Hello there.", voice: "openai:alloy" }] : [{ op: "add_marker", t: 1, label: "rv" }];
const alternatives = [{ label: "marker A", ops: [{ op: "add_marker", t: 1, label: "rvA" }] }, { label: "dark background", ops: [{ op: "set_settings", background: "#202020" }] }];
const tool = /options/.test(msg) ? "propose_alternatives" : "apply_ops", input = tool === "apply_ops" ? { revision: rev, ops, ...(/just/.test(msg) ? { only: [/just ([a-z0-9]+)/.exec(msg)[1]] } : {}) } : { revision: rev, alternatives }, toolName = "mcp__agentcut__" + tool;
${lines2({ type: "system", subtype: "init", session_id: "s2" })}
${lines2({ type: "assistant", message: { content: [{ type: "tool_use", name: "@toolName@", input: "@input@" }] } })}
const r = (await rpc("tools/call", { name: tool, arguments: input })).result;
${lines2({ type: "user", message: { content: [{ type: "tool_result", is_error: "@r.isError@", content: "@r.content@" }] } })}
${lines2({ type: "result", subtype: "success", session_id: "s2", result: "ok" })}
ch.stdin.end(); await new Promise((ok) => ch.on("close", ok));`);
      await js(`$("creview").click()`);
      check("review mode is off by default and turns on from the panel (a labelled checkbox)", await untilPage("review on", `$("creview").checked`) && (await (await fetch(ui.url + "api/chat")).json() as any).review === true);
      const ask = async (msg: string) => { await js(`(function(){var f=$("cform2"); __set(f.elements.msg, ${JSON.stringify(msg)}); f.requestSubmit();})()`); return untilPage("proposal shown", `!!$("cprop") && !__off("capprove")`, 30_000); };
      const r0 = load().revision, m0 = (load().markers ?? []).length;
      const shown = await ask("mark it");
      check("an agent edit waits in the panel: who, how many ops on which revision, its validation and the change it makes, the ops as sent; the status line says it waits; nothing saved",
        shown && /chat-agent/.test(await js(`$("cprop-title").textContent`)) && await js(`$("cprop").querySelectorAll(".achanges li").length >= 1`) && /add_marker/.test(await js(`$("cprop").querySelector("pre").textContent`))
        && await js(`!!document.querySelector('#wstatus [data-state="agent-review"]')`) && !await js(`!!$("cprop-speech")`) && load().revision === r0,
        { prop: await js(`$("cprop") ? $("cprop").textContent : "none"`), log: await js(`$("clog").textContent.slice(-400)`), errors: consoleErrors.slice(-3) });
      await click("#creject");
      check("  Reject: the panel says nothing changed, the agent's call fails as rejected, project.json is untouched",
        await untilPage("rejected", `!$("cprop") && !!document.querySelector("#clog .creview.rejected") && /✗/.test($("clog").textContent) && !__off("csend")`, 20_000) && load().revision === r0, await js(`$("clog").textContent.slice(-300)`));
      const onlyId = load().tracks.find((t: any) => t.id === "main").clips[0].id;
      await ask(`mark it, just ${onlyId}`);
      check("  a batch that declares only shows the clips it may change",
        (await js(`$("cprop").querySelector(".conly") ? $("cprop").querySelector(".conly").textContent : ""`)).includes(onlyId), await js(`$("cprop") ? $("cprop").textContent : "none"`));
      await click("#capprove");
      check("  Approve: the batch applies once, by the agent, and the page shows the new revision",
        await untilPage("approved", `!$("cprop") && !!document.querySelector("#clog .creview.approved") && !__off("csend")`, 20_000) && await untilFile((tl) => tl.revision === r0 + 1 && (tl.markers ?? []).length === m0 + 1)
        && await untilPage("page at the new revision", atRev(r0 + 1)), { rev: load().revision, log: await js(`$("clog").textContent.slice(-300)`) });
      const spoken = await ask("say hello");
      check("  a voiceover in a waiting edit: the panel says its length is estimated and the real speech is made only on approval",
        spoken && /estimated/.test(await js(`$("cprop-speech") ? $("cprop-speech").textContent : ""`)) && /add_voiceover/.test(await js(`$("cprop").querySelector("pre").textContent`)),
        await js(`$("cprop") ? $("cprop").textContent : "none"`));
      await click("#creject");
      await untilPage("voiceover rejected", `!$("cprop") && !__off("csend")`, 20_000);
      // the stream drops after the edit is shown: the answer's own reply settles the panel (no stuck Approve), and the page follows again after Reconnect
      {
        const r1 = load().revision;
        await ask("mark it once more");
        await js(`(function(){ var e = window.__es.at(-1); e.close(); e.dispatchEvent(new Event("error")); })(); true`);
        await untilPage("offline", `!!$("st-reconnect")`);
        await click("#capprove");
        check("  with the event stream gone, an approval the server confirms clears the panel and says so; it is applied once",
          await untilPage("settled without the stream", `!$("cprop") && $("msg").textContent.indexOf("revision ${r1 + 1}") >= 0`, 20_000) && await untilFile((tl) => tl.revision === r1 + 1),
          { prop: await js(`!!$("cprop")`), msg: await js(`$("msg").textContent`), rev: load().revision });
        const left = (await (await fetch(ui.url + "api/chat")).json() as any).proposal; // a row that failed leaves no edit waiting for the rows after it
        if (left) await fetch(ui.url + "api/chat/reject", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: left.id }) });
        await js(`$("st-reconnect").click(); true`);
        await untilPage("reconnected", `window.__es.at(-1).readyState === 1 && ${atRev(load().revision)} && !__off("csend")`, 20_000);
      }
      // a late read of the chat does not undo newer news: edit A is answered elsewhere while the stream is away; this page's Approve is refused and it reads the chat
      // again, the answer held back until edit B has been shown on the stream: B stays, A does not come back, and nothing is applied twice
      {
        const heldG: string[] = [];
        const holdG = (m: MessageEvent) => { // only the reads of the chat: a message sent meanwhile (POST /api/chat) goes on
          const msg = JSON.parse(String(m.data));
          if (msg.sessionId !== sessionId || msg.method !== "Fetch.requestPaused") return;
          if (msg.params.request.method === "GET") heldG.push(msg.params.requestId); else page("Fetch.continueRequest", { requestId: msg.params.requestId }).catch(() => {});
        };
        ws!.addEventListener("message", holdG);
        try {
          await ask("mark it, take A");
          const a = await js(`$("cprop").dataset.id`);
          await js(`(function(){ var e = window.__es.at(-1); e.close(); e.dispatchEvent(new Event("error")); })(); true`);
          await untilPage("offline", `!!$("st-reconnect")`);
          await fetch(ui.url + "api/chat/reject", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: a }) });
          await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/chat", requestStage: "Response" }] });
          await click("#capprove");
          await until(() => heldG.length > 0, 8000, 20);
          await js(`$("st-reconnect").click(); true`);
          await untilPage("reconnected, A gone", `window.__es.at(-1).readyState === 1 && !$("cprop")`, 20_000);
          const r2 = load().revision;
          await untilPage("send back", `!__off("csend")`, 20_000);
          await js(`(function(){var f=$("cform2"); __set(f.elements.msg, "mark it, take B"); f.requestSubmit();})()`);
          await untilPage("B shown", `!!$("cprop") && $("cprop").dataset.id !== ${JSON.stringify(a)}`, 30_000);
          const b = await js(`$("cprop").dataset.id`);
          await page("Fetch.disable");
          for (const id of heldG.splice(0)) await page("Fetch.continueRequest", { requestId: id }).catch(() => {});
          await sleep(600);
          check("  a read of the chat taken before edit B was shown, arriving after it, leaves B waiting in the panel (A not back); nothing applied",
            await js(`!!$("cprop") && $("cprop").dataset.id === ${JSON.stringify(b)} && !__off("capprove")`) && load().revision === r2, await js(`$("cprop") ? $("cprop").dataset.id : "none"`));
          const left = (await (await fetch(ui.url + "api/chat")).json() as any).proposal; // B is answered here whether or not the panel shows it
          if (left) await fetch(ui.url + "api/chat/reject", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: left.id }) });
          await untilPage("B rejected", `!$("cprop") && !__off("csend")`, 20_000);
        } finally {
          await page("Fetch.disable").catch(() => {});
          for (const id of heldG.splice(0)) await page("Fetch.continueRequest", { requestId: id }).catch(() => {});
          ws!.removeEventListener("message", holdG);
        }
      }
      // alternatives side by side, in both languages: each option's picture beside the project's, its change, and a choice before Apply
      for (const L of ["vi", "en"] as const) {
        await js(`$("lang").querySelector('[data-value="${L}"]').click()`);
        await untilPage(L, `$("lang").querySelector('[aria-checked="true"]').dataset.value === "${L}"`);
        const ra = load().revision, offered = await (async () => { await js(`(function(){var f=$("cform2"); __set(f.elements.msg, "give me options"); f.requestSubmit();})()`); return untilPage("alternatives shown", `!!$("cprop") && document.querySelectorAll("#cprop .calt").length === 2`, 30_000); })();
        const pics = await untilPage("pictures", `[].every.call(document.querySelectorAll("#cprop .calt-pics img"), function (i) { return i.complete && i.naturalWidth > 0; }) && document.querySelectorAll("#cprop .calt-pics img").length === 4`, 20_000);
        const title = await js(`$("cprop-title").textContent`), apply0 = await js(`$("capprove").textContent`);
        check(`alternatives (${L}): two options with their label, pictures (now and after) and change; Apply waits for a choice; nothing saved`,
          offered && pics && (L === "vi" ? /2 phương án/.test(title) && /Chọn một phương án/.test(apply0) : /2 alternatives/.test(title) && /Choose an option/.test(apply0))
          && await js(`__off("capprove") && /dark background/.test($("cprop").textContent) && $("cprop").querySelectorAll(".achanges li").length >= 2`) && load().revision === ra,
          { title, apply0, text: await js(`$("cprop") ? $("cprop").textContent.slice(0, 400) : "none"`) });
        await shot(`alternatives-${L}`);
        { // watch whole versions: reached and started with the keyboard, drawn by the server, played with sound; nothing is saved by looking
          const undos = () => readdirSync(join(dir, ".agentcut", "history", "undo")).length, u0 = undos();
          await js(`$("cwatch").querySelector('.cwatch-b[data-alt="1"]').focus()`);
          await ENTER();
          const played = await untilPage("version video", `!!$("cwatch-video") && $("cwatch-video").readyState >= 2 && $("cwatch-video").duration > 0`, 90_000);
          const info = await js(`(document.querySelector('#cwatch .cwatch-info[data-alt="1"]') || {textContent: ""}).textContent`), label = await js(`$("cwatch-video") ? $("cwatch-video").getAttribute("aria-label") : ""`);
          const heard = await js(`(function(){ var v = $("cwatch-video"); return !!v && v.muted === false && v.controls === true; })()`);
          check(`watch a version (${L}): the option's whole cut is drawn from the keyboard, plays as a video with sound on and controls, with its length, sound, loudness and checks named; every button stays; nothing is saved`,
            played && heard && (L === "vi" ? /có tiếng|không tiếng/.test(info) && /độ ồn/.test(info) && /Xem phương án 2/.test(label) : /with sound|no sound/.test(info) && /loudness/.test(info) && /Watch option 2/.test(label))
            && await js(`document.querySelectorAll("#cwatch .cwatch-b").length === 3 && document.querySelectorAll("#cprop .calt").length === 2`) && load().revision === ra && undos() === u0, { info, label, heard, rev: load().revision, ra });
          await js(`$("cwatch").querySelector('.cwatch-b[data-alt="-1"]').click()`);
          check(`  the project as it is is a version too, drawn on its own and shown beside the option's`, await untilPage("now version", `!!document.querySelector('#cwatch .cwatch-info[data-alt="-1"]') && !!document.querySelector('#cwatch .cwatch-info[data-alt="1"]')`, 90_000));
          await shot(`watch-${L}`);
          { // the stream is away while a version is drawn and ends meanwhile: after Reconnect the page catches up, no version stays busy for ever
            const jobs = async () => ((await (await fetch(ui.url + "api/jobs")).json()) as any).jobs as any[];
            await js(`(function(){ var e = window.__es.at(-1); e.close(); e.dispatchEvent(new Event("error")); })(); true`);
            await untilPage("offline", `!!$("st-reconnect")`);
            await js(`__set($("cwatch-a"), "0.25"); true`);
            await js(`$("cwatch").querySelector('.cwatch-b[data-alt="1"]').click()`);
            check("  a version asked for while the stream is away shows as drawing", await untilPage("drawing", `/(Drawing|Đang dựng) \\d+%/.test($("cwatch").querySelector('.cwatch-b[data-alt="1"]').textContent)`), await js(`$("cwatch").textContent`));
            await until(async () => !(await jobs()).some((j) => j.kind === "audition" && j.status === "running"), 90_000, 100);
            await js(`$("st-reconnect").click(); true`);
            check("  after Reconnect the version that ended meanwhile is shown (no version left drawing, its length is told)", await untilPage("caught up", `window.__es.at(-1).readyState === 1 && !/(Drawing|Đang dựng) \\d+%/.test($("cwatch").textContent) && !!document.querySelector('#cwatch .cwatch-info[data-alt="1"]')`, 30_000), await js(`$("cwatch").textContent`));
            await js(`__set($("cwatch-a"), ""); true`);
          }
        }
        if (L === "en") {
          const end = parseFloat(await js(`$("dur").textContent`));
          await js(`(function(){var i=$("calt-t"); if (i) __set(i, String(${end} + 1));})()`);
          check("  compared at a time past a version's end: each side says it has no picture there (no stand-in frame); a time inside it puts the pictures back",
            await untilPage("past the end", `document.querySelectorAll("#cprop .calt-pics img").length === 0 && document.querySelectorAll("#cprop .calt-none").length === 4 && /ends at/.test($("cprop").textContent)`)
            && (await js(`__set($("calt-t"), "0.5"); true`), await untilPage("pictures again", `document.querySelectorAll("#cprop .calt-pics img").length === 4`)),
            await js(`$("cprop") ? $("cprop").textContent.slice(0, 300) : "none"`));
        }
        if (L === "vi") {
          await click("#creject");
          check("  Từ chối tất cả (vi): nothing applied", await untilPage("rejected all", `!$("cprop") && !__off("csend")`, 20_000) && load().revision === ra);
          continue;
        }
        await click('#cprop .calts > .caltpick:nth-child(2) input');
        if (!await untilPage("picked", `!__off("capprove") && /Apply option 2/.test($("capprove").textContent)`))
          console.log("    pick:", await js(`(function(){var n=document.querySelector('#cprop .calts > .caltpick:nth-child(2) input'); if(!n) return "gone"; var r=n.getBoundingClientRect(), e=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return [n.checked,n.disabled,r.top,e&&e.outerHTML.slice(0,100),$("capprove").textContent].join(" | ")})()`));
        await click("#capprove");
        check("  choosing option 2 applies only it, as one revision; the log names the option and says the others were dropped",
          await untilPage("chosen", `!$("cprop") && /Option 2 \\(dark background\\) applied/.test($("clog").textContent) && !__off("csend")`, 20_000)
          && await untilFile((tl) => tl.revision === ra + 1 && tl.settings.background === "#202020" && !(tl.markers ?? []).some((m: any) => m.label === "rvA")),
          { rev: load().revision, bg: load().settings.background, log: await js(`$("clog").textContent.slice(-200)`) });
        await applyLatest(dir, [{ op: "set_settings", background: "#000000" }]);
      }
      await js(`$("creview").click()`);
      await untilPage("review off", `!$("creview").checked`);
      await applyLatest(dir, [{ op: "clear_markers", match: "rv" }]);
    }
    // limits that stop holding: a protected clip and track removed by another editor; the panel says so and Send is refused until they are removed (fail closed)
    {
      await applyLatest(dir, [{ op: "add_track", id: "tmpT", kind: "video" }, { op: "add_clip", track: "tmpT", type: "color", color: "blue", duration: 1, at: 0, id: "tmpP" }]);
      await untilPage("tmp clip", atRev(load().revision));
      await clickClip("tmpP");
      await js(`(function(){ var d = $("climits"); if (d && !d.open) d.querySelector("summary").click(); })()`);
      await click("#cprotect");
      await click("#ctrack-tmpT");
      await untilPage("protected tmp", `!!document.querySelector('#climits .cchip[data-id="tmpP"]') && $("ctrack-tmpT").checked`);
      const users = await js(`document.querySelectorAll("#clog .cuser").length`);
      await applyLatest(dir, [{ op: "remove_track", id: "tmpT" }]);
      await untilPage("removed", atRev(load().revision));
      await js(`(function(){var f=$("cform2"); __set(f.elements.msg, "anything"); f.requestSubmit();})()`);
      check("limits: a protected clip and track removed elsewhere are named as gone; Send is off and a submit is refused, nothing sent",
        await untilPage("lost", `!!$("climits-lost") && /tmpP/.test($("climits-lost").textContent) && /tmpT/.test($("climits-lost").textContent) && __off("csend") && $("msg").textContent.indexOf("no longer hold") >= 0`)
        && await js(`document.querySelectorAll("#clog .cuser").length`) === users, await js(`[$("climits").textContent.slice(0, 300), $("msg").textContent]`));
      await click('#climits .cchip[data-id="tmpP"]');
      if (await js(`!!$("ctrack-tmpT")`)) await click("#ctrack-tmpT");
      check("  removing them clears the warning and Send is back", await untilPage("cleared", `!$("climits-lost") && !__off("csend") && !$("ctrack-tmpT")`), await js(`$("climits").textContent.slice(0, 300)`));
    }
    // pointing with the keyboard: Esc cancels; arrows move the box, Shift+arrows resize it, Enter picks it and the consent box is next
    {
      await untilPage("the page shows the project as it is", atRev(load().revision));
      await click("#cpoint");
      await untilPage("pointer focused", `document.activeElement === $("vpoint") && $("vpoint").getAttribute("aria-label") === ${JSON.stringify(t("pointKeys"))}`);
      await press("Escape", "Escape", 27);
      check("keyboard point: Esc cancels and focus goes back to Point", await untilPage("cancelled", `!$("vpoint") && !$("cpointed") && document.activeElement === $("cpoint")`));
      await press("Tab", "Tab", 9); await press("Tab", "Tab", 9, undefined, 8); // Point reached with the keyboard, as a keyboard user does
      await untilPage("Point focused", `document.activeElement === $("cpoint")`);
      await ENTER();
      await untilPage("pointer again", `document.activeElement === $("vpoint") && $("vpointhint").textContent === ${JSON.stringify(t("pointHint"))}`);
      await press("ArrowRight", "ArrowRight", 39);
      await press("ArrowDown", "ArrowDown", 40, undefined, 8);
      await ENTER();
      const kbox = await untilPage("picked by keys", `!$("vpoint") && !!$("vpointed") && !!(document.activeElement && document.activeElement.closest("#cpointed"))`)
        && await js(`(function(){ var i = $("frame"), r = i.getBoundingClientRect(), w = ${load().settings.width}, h = ${load().settings.height}, k = Math.min(r.width / w, r.height / h), x = r.left + (r.width - w * k) / 2, y = r.top + (r.height - h * k) / 2, b = $("vpointed").getBoundingClientRect();
          return [(b.left - x) / (w * k), (b.top - y) / (h * k), b.width / (w * k), b.height / (h * k)]; })()`) as number[];
      check("  the arrows put the box at x 0.30, y 0.25, 0.50 x 0.55 of the picture; Enter picks it and focus moves to the sharing box",
        Array.isArray(kbox) && [0.3, 0.25, 0.5, 0.55].every((v, i) => Math.abs(kbox[i] - v) < 0.01), { kbox, page: await js(`({ focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), hint: $("vpointhint") ? $("vpointhint").textContent : null, pointed: $("cpointed") ? $("cpointed").textContent : null, box: !!$("vpointed"), inside: !!(document.activeElement && document.activeElement.closest("#cpointed")), time: $("time").textContent, vstat: $("vstat").textContent })`) });
      if (await js(`!!$("cunpoint")`)) await click("#cunpoint");
    }
    // the point names the picture on screen: while the exact frame of a new playhead time has not arrived, the pointer waits for it and picks nothing;
    // once it shows, the point is that time's; a later seek hides the box (the picture under it is another frame)
    {
      const heldF: string[] = [];
      const holdF = (m: MessageEvent) => { const msg = JSON.parse(String(m.data)); if (msg.sessionId === sessionId && msg.method === "Fetch.requestPaused") heldF.push(msg.params.requestId); };
      ws!.addEventListener("message", holdF);
      const rev = load().revision;
      try {
        await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/frame*" }] });
        await seekTo(1.5);
        await until(() => heldF.length > 0, 8000, 20);
        await click("#cpoint");
        await untilPage("pointer", `!!$("vpoint")`);
        const box = await js(`(function(){ var r = $("frame").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        await page("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x - 40, y: box.y - 40, button: "left", clickCount: 1 });
        await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 40, y: box.y + 40, button: "left", clickCount: 1 });
        check("point while the new time's frame is on its way: the pointer says it waits and a box picks nothing",
          await js(`!!$("vpoint") && !$("cpointed") && $("vpointhint").textContent === ${JSON.stringify(t("pointWait"))}`), await js(`[$("vpointhint") ? $("vpointhint").textContent : "no hint", !!$("cpointed")]`));
        await page("Fetch.disable");
        for (const id of heldF.splice(0)) await page("Fetch.continueRequest", { requestId: id }).catch(() => {});
        await untilPage("exact frame shown", `$("vpointhint").textContent === ${JSON.stringify(t("pointHint"))}`);
        await page("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x - 40, y: box.y - 40, button: "left", clickCount: 1 });
        await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 40, y: box.y + 40, button: "left", clickCount: 1 });
        check("  once it shows, the point is that frame: time 1.5 at this revision, drawn on the picture",
          await untilPage("pointed", `!!$("cpointed") && !!$("vpointed") && $("cpointed").textContent.indexOf(${JSON.stringify(t("pointed", 1.5, rev))}) >= 0`), await js(`$("cpointed") ? $("cpointed").textContent : "none"`));
        await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/frame*" }] });
        await seekTo(2.5);
        check("  a seek away hides the box at once (the picture is no longer the pointed one), with the point kept for the message",
          await untilPage("box hidden", `!$("vpointed") && !!$("cpointed")`), await js(`[!!$("vpointed"), !!$("cpointed")]`));
      } finally {
        await page("Fetch.disable").catch(() => {});
        for (const id of heldF.splice(0)) await page("Fetch.continueRequest", { requestId: id }).catch(() => {});
        ws!.removeEventListener("message", holdF);
      }
      if (await js(`!!$("cunpoint")`)) await click("#cunpoint");
      await seekTo(0);
    }
    // a drag that starts on one picture names that picture only: a revision from elsewhere that arrives mid-drag (its frame still on the way, or shown by the release)
    // picks nothing, and the box is drawn again on the picture now shown
    {
      const heldF: string[] = [];
      const holdF = (m: MessageEvent) => { const msg = JSON.parse(String(m.data)); if (msg.sessionId === sessionId && msg.method === "Fetch.requestPaused") heldF.push(msg.params.requestId); };
      ws!.addEventListener("message", holdF);
      const free = async () => { for (const id of heldF.splice(0)) await page("Fetch.continueRequest", { requestId: id }).catch(() => {}); };
      const hint = JSON.stringify(t("pointHint"));
      try {
        await click("#cpoint");
        await untilPage("pointer on the exact picture", `!!$("vpoint") && $("vpointhint").textContent === ${hint}`);
        const box = await js(`(function(){ var r = $("frame").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        const down = () => page("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x - 40, y: box.y - 40, button: "left", clickCount: 1 });
        const up = async () => { await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 40, y: box.y + 40, button: "left" }); await page("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 40, y: box.y + 40, button: "left", clickCount: 1 }); };
        await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/frame*" }] });
        await down();
        await applyLatest(dir, [{ op: "add_marker", t: 0.2, label: "middrag" }]);
        await until(() => heldF.length > 0, 8000, 20);
        await up();
        check("point: a drag released while a newer revision's picture is still on its way picks nothing",
          await js(`!$("cpointed") && !!$("vpoint") && $("vpointhint").textContent === ${JSON.stringify(t("pointWait"))}`), await js(`[!!$("cpointed"), $("vpointhint") && $("vpointhint").textContent]`));
        await page("Fetch.disable"); await free();
        await untilPage("the new picture shown", `${atRev(load().revision)} && $("vpointhint").textContent === ${hint}`);
        await down();
        await applyLatest(dir, [{ op: "add_marker", t: 0.3, label: "middrag" }]);
        await untilPage("another picture shown mid-drag", `${atRev(load().revision)} && $("vpointhint").textContent === ${hint}`);
        await sleep(200);
        await up();
        check("  a drag started on one picture and released on the next (shown meanwhile) picks nothing: the box is drawn again on the picture shown",
          await js(`!$("cpointed") && !!$("vpoint")`), await js(`[!!$("cpointed"), !!$("vpoint")]`));
        await press("Escape", "Escape", 27);
      } finally {
        await page("Fetch.disable").catch(() => {}); await free();
        ws!.removeEventListener("message", holdF);
      }
      await applyLatest(dir, [{ op: "clear_markers", match: "middrag" }]);
      await untilPage("markers cleared", atRev(load().revision));
      if (await js(`!!$("cunpoint")`)) await click("#cunpoint");
    }
    // limits and a pointed frame: the person marks the range and protects a clip, points at the picture with the mouse and agrees to share it; the
    // stand-in agent records the message it got and its server's env, then exits
    {
      const got = join(tmp, "chat-limits.json");
      fakeBin(bin, "claude", `${ARGS}const msg = fs.readFileSync(0, "utf8"); const cfg = JSON.parse(fs.readFileSync(after("--mcp-config"), "utf8")).mcpServers.agentcut;
fs.writeFileSync(${JSON.stringify(got + ".part")}, JSON.stringify({ msg, scope: cfg.env.AGENTCUT_SCOPE ?? null })); fs.renameSync(${JSON.stringify(got + ".part")}, ${JSON.stringify(got)}); // there once it is whole
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s3", result: "ok" }) + "\\n");`);
      const firstClip = load().tracks.find((t: any) => t.id === "main").clips[0].id;
      await clickClip(firstClip);
      await js(`(function(){ var d = $("climits"); if (d && !d.open) d.querySelector("summary").click(); })()`);
      await click("#cprotect");
      check("limits: Protect adds the selected clip; the summary names it", await untilPage("protected", `!!document.querySelector('#climits .cchip[data-id="${firstClip}"]') && $("climits").querySelector("summary").textContent.indexOf("${firstClip}") >= 0`));
      await untilPage("the page shows the project as it is", atRev(load().revision)); // the last edit's revision: a frame pointed at before it arrives is of the older one
      await click("#cpoint");
      await untilPage("pointer on the exact picture", `!!$("vpoint") && $("vpointhint").textContent === ${JSON.stringify(t("pointHint"))}`);
      const box = await js(`(function(){ var i = $("frame"), r = i.getBoundingClientRect(), w = ${load().settings.width}, h = ${load().settings.height}, k = Math.min(r.width / w, r.height / h);
        return { x: r.left + (r.width - w * k) / 2, y: r.top + (r.height - h * k) / 2, w: w * k, h: h * k }; })()`);
      const P = (u: number, v: number) => ({ x: box.x + u * box.w, y: box.y + v * box.h });
      await page("Input.dispatchMouseEvent", { type: "mousePressed", ...P(0.25, 0.25), button: "left", clickCount: 1 });
      await page("Input.dispatchMouseEvent", { type: "mouseMoved", ...P(0.5, 0.6), button: "left" });
      await page("Input.dispatchMouseEvent", { type: "mouseReleased", ...P(0.75, 0.75), button: "left", clickCount: 1 });
      const rev = load().revision;
      check("point: a box dragged on the picture becomes the frame of this revision and time, drawn on the picture; Send waits for consent",
        await untilPage("pointed", `!$("vpoint") && !!$("cpointed") && !!$("vpointed") && $("cpointed").textContent.indexOf("revision ${rev}") >= 0`) && await js(`__off("csend")`),
        await js(`({ pointed: $("cpointed") ? $("cpointed").textContent : "none", box: !!$("vpointed"), pointer: !!$("vpoint"), sendOff: __off("csend"), rev: $("rev").textContent, playing: !!document.querySelector("#video") && $("video").style.display })`));
      await click("#cconsent");
      await untilPage("consent", `!__off("csend")`);
      await js(`(function(){var f=$("cform2"); __set(f.elements.msg, "fix this"); f.requestSubmit();})()`);
      check("  sent: the agent gets the message, the frame's revision, region (0..1 of the picture, the letterbox left out) and image, and the limits; the log shows the picture and the limits; the pointer is cleared",
        await until(() => existsSync(got), 20_000) && await untilPage("sent", `!!document.querySelector("#clog .cuser .cframe img") && /${firstClip}/.test([].slice.call(document.querySelectorAll("#clog .cuser")).pop().querySelector(".cscope").textContent) && !$("cpointed") && !$("vpointed")`, 20_000)
        && (() => { const g = JSON.parse(readFileSync(got, "utf8")); return g.msg.startsWith("fix this") && g.msg.includes(`of revision ${rev}`) && (() => { const m = /region x=([\d.]+), y=([\d.]+), w=([\d.]+), h=([\d.]+)/.exec(g.msg); return !!m && [0.25, 0.25, 0.5, 0.5].every((v, i) => Math.abs(Number(m[i + 1]) - v) <= 0.01); })() // mouse events land on whole pixels
          && JSON.parse(g.scope).clips.join() === firstClip && /previews\/chat\/frame-r/.test(g.msg); })(),
        { got: existsSync(got) ? readFileSync(got, "utf8").slice(0, 300) : "nothing sent", page: await js(`({ img: !!document.querySelector("#clog .cuser .cframe img"), scope: [].map.call(document.querySelectorAll("#clog .cuser .cscope"), function (n) { return n.textContent; }), pointed: !!$("cpointed"), box: !!$("vpointed"), last: $("clog").lastElementChild && $("clog").lastElementChild.className })`) });
      await untilPage("run ended", `!__off("csend")`, 20_000);
      await js(`[].forEach.call(document.querySelectorAll("#climits .cchip"), function (b) { b.click(); })`);
      await untilPage("unprotected", `!document.querySelector("#climits .cchip")`);
    }
    // the selection goes along as context: shown before sending, sent, logged; nothing selected, nothing shown or sent
    {
      const got = join(tmp, "chat-selection.json");
      fakeBin(bin, "claude", `${ARGS}const msg = fs.readFileSync(0, "utf8"); const cfg = JSON.parse(fs.readFileSync(after("--mcp-config"), "utf8")).mcpServers.agentcut;
fs.writeFileSync(${JSON.stringify(got + ".part")}, JSON.stringify({ msg, scope: cfg.env.AGENTCUT_SCOPE ?? null })); fs.renameSync(${JSON.stringify(got + ".part")}, ${JSON.stringify(got)}); // there once it is whole
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s4", result: "ok" }) + "\\n");`);
      const id = load().tracks.find((t: any) => t.id === "main").clips[0].id;
      const send = async (msg: string) => {
        rmSync(got, { force: true });
        await js(`(function(){var f=$("cform2"); __set(f.elements.msg, ${JSON.stringify(msg)}); f.requestSubmit();})()`);
        await until(() => existsSync(got), 20_000);
        await untilPage("run ended", `!__off("csend")`, 20_000);
        return existsSync(got) ? JSON.parse(readFileSync(got, "utf8")) : { msg: "" };
      };
      const lastUser = `[].slice.call(document.querySelectorAll("#clog .cuser")).pop()`;
      await reload(); // a fresh page has nothing selected and no marks
      await click("#tab-chat");
      await untilPage("chat panel", `!!document.querySelector("#cform2 textarea")`);
      check("selection: with nothing selected nothing is shown", !(await js(`!!$("csel")`)));
      const none = await send("hello");
      check("  and the message goes unchanged, logged with nothing beside it", none.msg === "hello" && await untilPage("plain", `(function(){ var u = ${lastUser}; return u.textContent === "hello"; })()`), none);
      await clickClip(id);
      await seekTo(0.25); await press("i", "KeyI", 73);
      await seekTo(1); await press("o", "KeyO", 79);
      check("selection: before sending, the composer shows the selected clip and the marked range",
        await untilPage("shown", `!!$("csel") && $("csel").textContent.indexOf(${JSON.stringify(id)}) >= 0 && /0\.25–1 s/.test($("csel").textContent)`), await js(`$("csel") ? $("csel").textContent : "none"`));
      for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
        await lang(l); await viewport(w, h);
        await js(`$("csel").scrollIntoView({ block: "center", inline: "end" })`);
        check(`  the selection line fits its panel (${l}, ${w} px)`, await js(`(function(){ var n = $("csel"), b = n.getBoundingClientRect(), p = $("chat").getBoundingClientRect(); return n.scrollWidth <= n.clientWidth + 1 && b.left >= p.left - 1 && b.right <= p.right + 1; })()`));
        await shot(`chat-selection-${l}-${w}`);
        await js(`$("main").scrollLeft = 0`);
      }
      await lang("en"); await viewport(1440);
      const sel = await send("brighter here");
      check("  sent: the agent gets the clip and the range after the message, with no limit; the log shows what went along",
        sel.msg.startsWith("brighter here\n\n[") && sel.msg.includes(`"${id}" (`) && /range 0\.25-1 s/.test(sel.msg) && sel.scope === null
        && await untilPage("logged", `(function(){ var u = ${lastUser}; return !!u.querySelector(".csel") && u.querySelector(".csel").textContent.indexOf(${JSON.stringify(id)}) >= 0 && /0\.25–1 s/.test(u.querySelector(".csel").textContent); })()`), { sel, log: await js(`${lastUser}.textContent`) });
      await click("#cselclear");
      check("  the composer's button deselects the clips; the marked range stays", await untilPage("deselected", `!$("cselclear") && /0\\.25–1 s/.test($("csel").textContent) && $("csel").textContent.indexOf(${JSON.stringify(id)}) < 0 && !document.querySelector(".clip.sel")`), await js(`$("csel") && $("csel").textContent`));
    }
    // which model answers (a stand-in pi whose default is claude-code/default): named in the log and above it, a warning when another answers, kept over a reload
    {
      const piDir = join(tmp, "chat-pi-agent"), said = join(tmp, "chat-pi.jsonl"), PI_DIR = process.env.PI_CODING_AGENT_DIR;
      mkdirSync(piDir, { recursive: true });
      writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "claude-code", defaultModel: "default" }));
      process.env.PI_CODING_AGENT_DIR = piDir;
      fakeBin(bin, "pi", `${ARGS}fs.readFileSync(0); process.stdout.write(fs.readFileSync(${JSON.stringify(said)}, "utf8"));`);
      const answer = async (provider: string, model: string, responseModel?: string) => {
        writeFileSync(said, [{ type: "session", id: "p9" }, { type: "message_end", message: { role: "assistant", provider, model, responseModel, content: [{ type: "text", text: "Done that." }] } }, { type: "agent_end" }].map((o) => JSON.stringify(o) + "\n").join(""));
        const before = await js(`$("clog").querySelectorAll(".cbot").length`);
        await js(`fetch("/api/chat").then((r) => r.json()).then((c) => fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "tidy", cli: "pi", review: c.review }) }))`);
        return untilPage("answered", `$("clog").querySelectorAll(".cbot").length > ${before} && !__off("csend")`, 20_000);
      };
      const fits = (id: string) => js(`(function(){ var n = $("${id}"), b = n.getBoundingClientRect(), p = $("chat").getBoundingClientRect(); return b.width > 0 && b.height > 0 && n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1 && b.left >= p.left - 1 && b.right <= p.right + 1; })()`);
      const shots = async (name: string, ids: string[]) => {
        for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
          await lang(l); await viewport(w, h);
          await js(`$("${ids[0]}").scrollIntoView({ block: "center", inline: "end" })`);
          for (const id of ids) check(`  #${id} fits its panel (${l}, ${w} px)`, await fits(id));
          await shot(`${name}-${l}-${w}`);
          await js(`$("main").scrollLeft = 0`);
        }
        await lang("en"); await viewport(1440);
      };
      try {
        const ok = await answer("claude-code", "default", "claude-opus-5");
        check("model: the answer is named as the CLI reports it, in the log and above it, with no warning", ok && await untilPage("named", `!!$("cmodel") && $("cmodel").textContent === "Model: claude-code/default (claude-opus-5)"`)
          && await js(`[].some.call($("clog").querySelectorAll(".cmodel"), function (n) { return n.textContent === "claude-code/default (claude-opus-5)"; }) && !$("cmodelwarn")`), await js(`$("chat").textContent.slice(0, 600)`));
        await shots("chat-model", ["cmodel"]);
        await answer("zai", "glm-5.3");
        const warned = `!!$("cmodelwarn") && $("cmodelwarn").getAttribute("role") === "alert" && /zai\\/glm-5\\.3 is answering, not your default claude-code\\/default\\./.test($("cmodelwarn").textContent) && /bill separately.*new chat.*login/.test($("cmodelwarn").textContent) && !$("cmodel")`;
        check("  another model than the default: a warning naming both, the billing and what helps", await untilPage("warned", warned), await js(`$("cmodelwarn") && $("cmodelwarn").textContent`));
        await answer("zai", "glm-5.3");
        check("  still one warning after the next answer from it", await js(`document.querySelectorAll("#cmodelwarn").length === 1 && !__off("csend")`));
        await reload();
        await click("#tab-chat");
        check("  a reloaded page shows the model and the warning", await untilPage("kept", warned), await js(`$("chat") && $("chat").textContent.slice(0, 600)`));
        await answer("zai", "glm-5.3");
        await shots("chat-model-warn", ["cmodelwarn"]);
        // the warning takes height from what is above the form: the message box and Send stay on screen with nothing scrolled
        for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
          await lang(l); await viewport(w, h);
          const out = await js(`(function(){ var p = $("chat"); [p].concat([].slice.call(p.querySelectorAll("div"))).forEach(function (n) { n.scrollTop = 0; });
            $("main").scrollLeft = 0; if (innerWidth < 1000) p.scrollIntoView({ block: "nearest", inline: "end" });
            var r = p.getBoundingClientRect();
            return [p.querySelector("textarea"), $("csend")].map(function (n) { var b = n.getBoundingClientRect(); return Math.round(Math.max(r.top - b.top, b.bottom - Math.min(r.bottom, innerHeight), -b.top)); }); })()`) as number[];
          check(`  with the warning, the message box and Send show without scrolling (${l}, ${w}x${h})`, !!await js(`!!$("cmodelwarn")`) && out.every((px) => px <= 0), { pixelsOutside: out });
          await shot(`chat-model-warn-form-${l}-${w}`);
          await js(`$("main").scrollLeft = 0`);
        }
        await lang("en"); await viewport(1440);
        await click("#cnew");
        check("  New chat takes the model and the warning away", await untilPage("fresh", `!$("cmodel") && !$("cmodelwarn")`));
      } finally { if (PI_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = PI_DIR; }
    }
    } finally { process.env.PATH = PATH; }
    await click("#tab-media");
  }
  console.log("form inspector");
  {
    await untilPage("the page shows the project as it is", atRev(load().revision)); // the history rows' last redo: an edit sent before it arrives is a conflict
    const setF = (id: string, v: string) => typeIn(`$(${JSON.stringify(id)})`, v);
    await clickClip("blink");
    // CapCut's Basic tab: a labelled number per property and a keyframe diamond beside each animatable one
    await untilPage("basic tab", `$("selinfo").textContent.indexOf("blink on ") === 0 && !!document.querySelector('#sidebody [data-prop="opacity"] .pnum')`);
    await viewport(700, 768);
    // Reserve a classic scrollbar’s 15 px on hosts where scrollbars overlay the controls.
    await js(`(() => { const body = $("sidebody"); body.style.marginRight = Math.max(0, 15 - (body.offsetWidth - body.clientWidth)) + "px"; })()`);
    check("the opacity slider has dragging room at 700 px", await js(`(() => {
      const row = document.querySelector('[data-prop="opacity"]');
      return row.querySelector(".astryx-slider-track").getBoundingClientRect().width > 2 * row.querySelector(".astryx-slider-thumb").getBoundingClientRect().width;
    })()`));
    await viewport(360, 768);
    check("at 360 px the header wraps instead of widening the page: every header control is on screen", await js(`(() => {
      const out = [].filter.call(document.querySelectorAll("#top button, #top input, #top [role=radio], #top #wstatus"), (n) => { const b = n.getBoundingClientRect(); return b.width > 0 && (b.left < 0 || b.right > innerWidth); });
      return document.documentElement.scrollWidth <= innerWidth && out.length === 0;
    })()`), await js(`[document.documentElement.scrollWidth, $("top").scrollWidth, $("top").getBoundingClientRect().height]`));
    check("at 360 px the preview keeps its width and the inspector scrolls into view", await js(`(() => {
      const main = $("main"), viewer = $("viewer");
      const track = document.querySelector('[data-prop="opacity"] .astryx-slider-track');
      const previewFits = viewer.getBoundingClientRect().width >= 270 && viewer.getBoundingClientRect().right <= main.getBoundingClientRect().right;
      track.scrollIntoView({ block: "nearest", inline: "end" });
      const inspectorFits = main.scrollLeft > 0 && track.getBoundingClientRect().right <= main.getBoundingClientRect().right
        && track.getBoundingClientRect().width >= 40;
      main.scrollLeft = 0;
      return previewFits && inspectorFits;
    })()`), await js(`(() => { const r = (n) => n && [Math.round(n.getBoundingClientRect().left * 10) / 10, Math.round(n.getBoundingClientRect().width * 10) / 10];
      return { viewer: r($("viewer")), main: r($("main")), track: r(document.querySelector('[data-prop="opacity"] .astryx-slider-track')), w: innerWidth, full: !!document.fullscreenElement, cols: getComputedStyle($("main")).gridTemplateColumns, ls: localStorage.getItem("agentcut.layout") }; })()`));
    await js(`$("sidebody").style.marginRight = ""`);
    await viewport(1440);
    {
      // the inspector's six tabs fit its 300 px column in both languages, as CapCut's row does (no scroll arrows to reach Adjust and More)
      const fits = `(function(){var n=document.querySelector("#side nav"), w=0; [].forEach.call(document.querySelectorAll("[id^=itab-]"), function (t) { w += t.getBoundingClientRect().width; }); return w <= n.getBoundingClientRect().width;})()`;
      await viewport(1180);
      const en = await untilPage("tabs fit en", fits);
      await lang("vi");
      const vi = await untilPage("tabs fit vi", `$("play").textContent === "Phát" && ${fits}`);
      await lang("en");
      await viewport(1440);
      check("the inspector's tabs fit a 1180 px window in English and in Vietnamese", en && vi, { en, vi });
    }
    await typeIn(`document.querySelector('#sidebody [data-prop="opacity"] .pnum')`, "40");
    check("the Basic tab's Opacity number (in %) sets the clip's opacity", await untilFile((tl) => clipIn(tl, "blink")?.opacity === 0.4), clipIn(load(), "blink"));
    await untilPage("opacity seen", atRev(load().revision));
    {
      const before = readFileSync(join(dir, "project.json"), "utf8"), num = `document.querySelector('#sidebody [data-prop="opacity"] .pnum')`;
      await typeIn(num, "");
      await js(`(function(){var i=${num}; i.focus(); i.blur();})()`);
      await sleep(400);
      check("  a cleared number, or one only passed through, saves nothing and shows the value again", readFileSync(join(dir, "project.json"), "utf8") === before && await js(`${num}.value`) === "40", await js(`${num}.value`));
    }
    {
      const num = `document.querySelector('#sidebody [data-prop="opacity"] .pnum')`, side = (s: string) => `$("sidebody").textContent.includes(${JSON.stringify(s)})`;
      const remote = t("fieldRemote", "").trim(), animatedNote = t("fieldAnimated");
      // a draft is compared with the stored number at full precision: an agent's change smaller than a thousandth is a conflict, not overwritten
      await js(`(function(){var i=${num}; i.focus(); __set(i, "50");})()`);
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { opacity: 0.400001 } }]);
      check("an agent's change of a number smaller than a thousandth still shows as a conflict with the draft",
        await untilPage("tiny conflict", `${atRev(load().revision)} && ${num}.value === "50" && ${side(remote)}`), await js(`$("sidebody").textContent.slice(0, 300)`));
      // the draft belongs to its clip: another clip's tab shows that clip's value (leaving the field in conflict saves nothing)
      await applyLatest(dir, [{ op: "add_clip", track: "text", text: "Other", at: 3, duration: 0.5, id: "other" }]);
      await untilPage("other seen", `${atRev(load().revision)} && !!${node("other")}`);
      await clickClip("other");
      check("another clip's Basic tab shows its own opacity, not the draft or the conflict of the last clip",
        await untilPage("other basic", `$("selinfo").textContent.indexOf("other on ") === 0 && ${num}.value === "100" && !${side(remote)}`), await js(`[${num} && ${num}.value, $("sidebody").textContent.slice(0, 200)]`));
      check("  and the last clip kept the agent's value", clipIn(load(), "blink")?.opacity === 0.400001, clipIn(load(), "blink"));
      await clickClip("blink");
      await untilPage("blink basic", `$("selinfo").textContent.indexOf("blink on ") === 0 && !!${num}`);
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { opacity: 0.4 } }]);
      await untilPage("opacity back", `${atRev(load().revision)} && ${num}.value === "40"`);
      // a draft of a property that gets keyframes meanwhile is not saved: the field is disabled and says why
      await js(`(function(){var i=${num}; i.focus(); __set(i, "55");})()`);
      await applyLatest(dir, [{ op: "set_keyframes", id: "blink", prop: "opacity", keyframes: [[0, 1], [0.2, 0.5]] }]);
      await untilPage("animated", `${atRev(load().revision)} && ${side(animatedNote)}`);
      await js(`$("msg").className = ""; (function(){var i=${num}; i.blur();})()`);
      await sleep(500);
      check("a draft of a property that got keyframes meanwhile is not saved when the field is left",
        clipIn(load(), "blink")?.opacity === 0.4 && !!clipIn(load(), "blink")?.keyframes?.opacity && await js(`$("msg").className !== "err"`), { clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
      await clickClip("other");
      await untilPage("other again", `$("selinfo").textContent.indexOf("other on ") === 0`);
      await applyLatest(dir, [{ op: "set_keyframes", id: "blink", prop: "opacity", keyframes: null }, { op: "remove_clip", id: "other" }]);
      await untilPage("cleaned", `${atRev(load().revision)} && !${node("other")}`);
      await clickClip("blink");
      await untilPage("blink basic again", `$("selinfo").textContent.indexOf("blink on ") === 0 && ${num}.value === "40" && !${side(animatedNote)}`);
      // the slider saves the value it is moved to
      await js(`document.querySelector('#sidebody [data-prop="opacity"] [role="slider"]').focus()`);
      await press("End", "End", 35);
      check("the Opacity slider moved with the keyboard saves the value it ends on", await untilFile((tl) => clipIn(tl, "blink")?.opacity === 1), { clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { opacity: 0.4 } }]);
      await untilPage("opacity restored", `${atRev(load().revision)} && ${num}.value === "40"`);
    }
    await seekTo(0.4);
    await js(`document.querySelector('#sidebody [data-prop="scale"] .kfd').click()`);
    check("  and the Scale diamond adds a scale keyframe at the playhead (clip time 0.1 s, the clip's own scale 1)", await untilFile((tl) => JSON.stringify(clipIn(tl, "blink")?.keyframes?.scale) === "[[0.1,1]]"), clipIn(load(), "blink")?.keyframes);
    await untilPage("key seen", `${atRev(load().revision)} && document.querySelector('#sidebody [data-prop="scale"] .kfd').classList.contains("at")`);
    await js(`document.querySelector('#sidebody [data-prop="scale"] .kfd').click()`);
    check("  the same diamond on that key removes it", await untilFile((tl) => !clipIn(tl, "blink")?.keyframes?.scale), clipIn(load(), "blink")?.keyframes);
    await untilPage("key gone", atRev(load().revision));
    {
      // a first X key on a clip placed by a position preset takes where it is drawn (as Premiere, Final Cut and CapCut start a key at the current value)
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { position: "top_left", margin: "10%" } }]);
      await untilPage("preset seen", atRev(load().revision));
      const was = await api.placedAt(dir, "blink", 0.1);
      await js(`document.querySelector('#sidebody [data-prop="x"] .kfd').click()`);
      const kx = (tl: any) => clipIn(tl, "blink")?.keyframes?.x;
      check("  the X diamond on a clip placed by a position preset keys the x it is drawn at; the preset still places y, and the clip does not move",
        await untilFile((tl) => !!kx(tl)) && JSON.stringify(kx(load())) === JSON.stringify([[0.1, was.x]]) && clipIn(load(), "blink").position === "top_left"
        && clipIn(load(), "blink").y === undefined && JSON.stringify(await api.placedAt(dir, "blink", 0.1)) === JSON.stringify({ ...was, revision: load().revision }),
        { was, clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
      await untilPage("x key seen", atRev(load().revision));
      {
        // an edit that lands while the page waits for the placement: the key goes out at the revision measured, so it is a conflict, not a stale overwrite
        await js(`(function(){ var f = window.fetch; window.__hold = null; window.fetch = function (u) { var r = f.apply(this, arguments); if (String(u) !== "/api/placed") return r;
          window.fetch = f; return r.then(function (x) { return new Promise(function (ok) { window.__hold = function () { ok(x); }; }); }); }; })()`);
        await js(`document.querySelector('#sidebody [data-prop="y"] .kfd').click()`);
        await untilPage("placed asked", `!!window.__hold`);
        await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { margin: "12%" } }]);
        await untilPage("newer seen", atRev(load().revision));
        const revN = load().revision;
        await js(`$("msg").className = ""; window.__hold()`);
        check("  a placement measured before a newer edit is sent at its own revision: a conflict, and the newer edit stays",
          await untilPage("conflict", `$("msg").className === "err" && $("msg").textContent.indexOf("conflict") >= 0`) && load().revision === revN && !clipIn(load(), "blink").keyframes?.y && clipIn(load(), "blink").margin === "12%",
          { msg: await js(`$("msg").textContent`), clip: clipIn(load(), "blink") });
      }
      await applyLatest(dir, [{ op: "set_keyframes", id: "blink", prop: "x", keyframes: null }, { op: "update_clip", id: "blink", set: { position: null, margin: null } }]);
      await untilPage("x key gone", atRev(load().revision));
    }
    {
      // the transition picker: another type keeps the transition's length and the clip's place (a crossfade of 0.1 s into blink, on a track that is not magnetic)
      await applyLatest(dir, [{ op: "add_clip", track: "text", text: "Before", at: 0, duration: 0.35, id: "tpre" }, { op: "add_transition", to: "blink", type: "crossfade", duration: 0.1 }]);
      {
        await untilPage("transition seen", atRev(load().revision));
        const s0 = clipIn(load(), "blink").start;
        await click("#itab-anim");
        // with a search box the Selector's trigger is the [aria-haspopup] button (Astryx moves the combobox role to the search input)
        await untilPage("anim tab", `!!document.querySelector('#sidebody [data-prop="transition"] [aria-haspopup]')`);
        const picked = await pick(`document.querySelector('#sidebody [data-prop="transition"] [aria-haspopup]')`, "dip_black");
        check("  changing the transition's type keeps its length and the clip's start", await untilFile((tl) => JSON.stringify(clipIn(tl, "blink")?.transition) === '{"type":"dip_black","duration":0.1}' && clipIn(tl, "blink").start === s0),
          { picked, clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
        await untilPage("type seen", atRev(load().revision));
        // the clip before it removed, a transition left on what is now the first clip can only be cleared: the picker offers its own type and nothing else
        await applyLatest(dir, [{ op: "remove_clip", id: "tpre" }]);
        await untilPage("pre gone", atRev(load().revision));
        await js(`document.querySelector('#sidebody [data-prop="transition"] [aria-haspopup]').click()`);
        await untilPage("options", `[].some.call(document.querySelectorAll('[role="option"]'), function (o) { return o.getClientRects().length; })`);
        const offered = await js(`[].filter.call(document.querySelectorAll('[role="option"]'), function (o) { return o.getClientRects().length; }).map(function (o) { return o.textContent.trim(); })`) as string[];
        await page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        check("  on what is now the first clip the picker offers only clearing the transition left there, no other type", JSON.stringify(offered) === '["dip_black"]', offered);
        await applyLatest(dir, [{ op: "add_transition", to: "blink", type: "none" }, { op: "update_clip", id: "blink", set: { start: 0.3 } }]);
        await untilPage("transition gone", atRev(load().revision));
      }
    }
    await click("#itab-more");
    check("the More tab shows the clip's fields in the form", await untilPage("form", `$("selinfo").textContent.indexOf("blink on ") === 0 && !!$("f-text") && $("f-text").value === "Blink"`), await js(`!!$("cform")`));
    await setF("f-text", "Blinked");
    check("a text field edit is update_clip of that field", await untilFile((tl) => clipIn(tl, "blink")?.text === "Blinked"), { clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
    await untilPage("text seen", `${atRev(load().revision)} && $("f-text").value === "Blinked"`);
    await js(`$("f-text").focus(); __set($("f-text"), "My draft");`);
    await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Agent edit" } }]);
    check("live sync retains a focused draft and displays both values on a same-field change",
      await untilPage("field conflict", `${atRev(load().revision)} && document.activeElement === $("f-text") && $("f-text").value === "My draft" && $("cform").textContent.includes("Latest value: Agent edit")`));
    await js(`$("msg").className = ""; $("f-text").blur()`);
    await sleep(500);
    check("  leaving the field during the conflict saves nothing: the agent's value stays until a choice is made",
      clipIn(load(), "blink")?.text === "Agent edit" && await js(`$("msg").className !== "err" && $("f-text").value === "My draft" && $("cform").textContent.includes("Latest value: Agent edit")`),
      { clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });
    await js(`Array.from($("cform").querySelectorAll("button")).find(b => b.textContent === "Keep my value").click()`);
    check("keeping the draft saves it at the latest revision", await untilFile((tl) => tl.tracks.some((tr: any) => tr.clips.some((c: any) => c.id === "blink" && c.text === "My draft"))));
    await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Blinked" } }]);
    await untilPage("restored text", `${atRev(load().revision)} && $("f-text").value === "Blinked"`);
    await js(`$("f-background").focus(); __set($("f-background"), "red");`);
    await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { background: { color: "blue", padding: 12 } } }]);
    check("changing a simple field into a structured value retains the draft and shows the conflict",
      await untilPage("structured field conflict", `${atRev(load().revision)} && $("f-background").value === "red" && $("cform").textContent.includes("Latest value: {")`));
    await js(`Array.from($("cform").querySelectorAll("button")).find(b => b.textContent === "Use latest value").click()`);
    {
      // the page keeps the newest state it was given: a state of an older revision that arrives late is not shown over it
      await js(`fetch("/api/state", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (s) { window.__old = s; })`);
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Newer" } }]);
      await untilPage("newer text", `${atRev(load().revision)} && $("f-text").value === "Newer"`);
      await js(`window.__es[0].dispatchEvent(new MessageEvent("state", { data: JSON.stringify(window.__old) }))`);
      await sleep(400);
      check("a state of an older revision that arrives late is not shown over the newer one",
        await js(`${atRev(load().revision)} && $("f-text").value === "Newer" && window.__old.revision < ${load().revision}`), { shown: await js(`$("rev").textContent`), rev: load().revision });

      // a field typed back to its value holds no draft: a later agent edit of it shows at once, with no conflict
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Blinked" } }]);
      await untilPage("text back", `${atRev(load().revision)} && $("f-text").value === "Blinked"`);
      await js(`$("f-text").focus(); __set($("f-text"), "Blinkedx"); __set($("f-text"), "Blinked");`);
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Agent again" } }]);
      check("a field typed back to its value holds no draft: the agent's later edit of it shows, with no conflict",
        await untilPage("no draft", `${atRev(load().revision)} && $("f-text").value === "Agent again" && !$("cform").textContent.includes("Latest value")`), await js(`$("cform").textContent.slice(0, 200)`));
      await js(`$("f-text").blur()`);

      // a draft whose field nobody else changed is saved at the newest revision, also after an edit of another field landed
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Blinked" } }]);
      await untilPage("text back again", `${atRev(load().revision)} && $("f-text").value === "Blinked"`);
      await js(`$("f-text").focus(); __set($("f-text"), "Rebased");`);
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { font_size: 90 } }]);
      await untilPage("other field seen", `${atRev(load().revision)} && $("f-text").value === "Rebased"`);
      await js(`$("msg").className = ""; $("f-text").blur()`);
      check("a draft is saved over an edit of another field that landed after it was typed, not refused as a conflict",
        await untilFile((tl) => clipIn(tl, "blink")?.text === "Rebased" && clipIn(tl, "blink")?.font_size === 90) && await untilPage("rebased", `$("msg").className !== "err" && !$("cform").textContent.includes("Latest value")`),
        { clip: clipIn(load(), "blink"), msg: await js(`$("msg").textContent`) });

      // after its own save the field shows the saved value while the page's state has not caught up (its stream is closed here, so it never does)
      await untilPage("rebased seen", atRev(load().revision));
      const shownBefore = load().revision;
      await js(`window.__es.forEach(function (e) { e.close(); })`);
      await typeIn(`$("f-text")`, "Saved here");
      check("after a save the field shows the saved value while the page still shows the older revision",
        await untilFile((tl) => clipIn(tl, "blink")?.text === "Saved here") && await untilPage("saved shown", `${atRev(shownBefore)} && $("f-text").value === "Saved here" && $("cform").textContent.includes(${JSON.stringify(t("fieldSaved"))})`),
        { field: await js(`$("f-text").value`), rev: await js(`$("rev").textContent`), file: load().revision });
      await applyLatest(dir, [{ op: "update_clip", id: "blink", set: { text: "Blinked", font_size: null } }]);
      await js(`location.reload()`); // a new stream: the page follows the project again
      await untilPage("reloaded", `${atRev(load().revision)} && !!${node("blink")}`);
      await clickClip("blink");
      await untilPage("blink again", `$("selinfo").textContent.indexOf("blink on ") === 0 && !!$("itab-more")`);
      await click("#itab-more");
      await untilPage("form again", `!!$("f-text") && $("f-text").value === "Blinked"`);
    }
    const before = readFileSync(join(dir, "project.json"), "utf8");
    await js(`$("msg").className = ""`);
    await setF("f-opacity", "2");
    check("an out-of-range value shows the validation message and changes nothing", await untilPage("range error", `$("msg").className === "err" && $("msg").textContent.indexOf("opacity") >= 0`)
      && readFileSync(join(dir, "project.json"), "utf8") === before, await js(`$("msg").textContent`));
    await js(`$("f-uppercase").click()`);
    check("a checkbox sets the boolean field", await untilFile((tl) => clipIn(tl, "blink")?.uppercase === true), clipIn(load(), "blink"));
    await untilPage("upper seen", atRev(load().revision));
    check("enabled shows ticked when the field is absent", await js(`$("f-enabled").checked === true`));
    await js(`$("f-enabled").click()`);
    check("  unticking enabled disables the clip (enabled false)", await untilFile((tl) => clipIn(tl, "blink")?.enabled === false), clipIn(load(), "blink"));
    await untilPage("disabled seen", `${atRev(load().revision)} && $("f-enabled").checked === false`);
    await js(`$("f-enabled").click()`);
    check("  ticking it again enables it (the field is dropped)", await untilFile((tl) => clipIn(tl, "blink") && clipIn(tl, "blink").enabled === undefined), clipIn(load(), "blink"));
    await untilPage("enabled seen", atRev(load().revision));
    await clickClip("rb1");
    await untilPage("rb1", `$("selinfo").textContent.indexOf("rb1 on ") === 0 && !!$("itab-more")`);
    await click("#itab-more");
    check("another clip's form shows its own values, not what was typed into the last one", await untilPage("video form", `$("selinfo").textContent.indexOf("rb1 on ") === 0 && !!$("f-exposure") && $("f-opacity").value === ""`), await js(`$("f-opacity") && $("f-opacity").value`));
    await setF("f-exposure", "0.5");
    check("a grade field is merged into the clip's colour grade", await untilFile((tl) => clipIn(tl, "rb1")?.color?.exposure === 0.5), clipIn(load(), "rb1"));
    await untilPage("grade seen", atRev(load().revision));
    await pick(`$("f-look")`, "portra");
    check("  and the look list sets the look beside it", await untilFile((tl) => clipIn(tl, "rb1")?.color?.look === "portra" && clipIn(tl, "rb1")?.color?.exposure === 0.5), clipIn(load(), "rb1")?.color);
    {
      await untilPage("look seen", atRev(load().revision));
      await click("#itab-color");
      const expo = `[].filter.call(document.querySelectorAll("#sidebody .prop"), function (p) { var l = p.querySelector("label"); return l && l.textContent === ${JSON.stringify(t("cExposure"))}; })[0]`;
      await untilPage("color tab", `$("selinfo").textContent.indexOf("rb1 on ") === 0 && !!${expo} && !!${expo}.querySelector('[role="slider"]')`);
      await js(`${expo}.querySelector('[role="slider"]').focus()`);
      await press("End", "End", 35);
      check("  a grade slider moved with the keyboard saves the value it ends on", await untilFile((tl) => clipIn(tl, "rb1")?.color?.exposure === 3), { color: clipIn(load(), "rb1")?.color, msg: await js(`$("msg").textContent`) });
      await applyLatest(dir, [{ op: "update_clip", id: "rb1", set: { color: { exposure: 0.5 } } }]);
      await untilPage("exposure back", atRev(load().revision));
      await click("#itab-more");
      await untilPage("rb1 form", `!!$("f-exposure") && $("f-exposure").value === "0.5"`);
    }
  }
  // The library: every look, effect, transition and text style with a rendered still; a click puts it on the selected clip, a drag on the clip under the pointer, a text style on a free lane is a new title
  console.log("library");
  {
    const item = (k: string) => `document.querySelector('[data-lib="${k}"]')`;
    const libDrop = (k: string, target: string, sec: number) => js(`(function(){
      var dt = new DataTransfer(); ${item(k)}.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
      var t = ${target}, lane = t.closest(".lane"), r = lane.querySelector(".lclips").getBoundingClientRect(), x = r.left + ${sec} * ${zoomPps};
      t.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, clientX: x, clientY: r.top + 5, bubbles: true, cancelable: true }));
      t.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, clientX: x, clientY: r.top + 5, bubbles: true, cancelable: true }));
    })()`);
    await untilPage("the page shows the project as it is", atRev(load().revision));
    await click("#tab-lib-look");
    check("the Filters tab shows each look with its still", await untilPage("still", `!!${item("look/warm")} && ${item("look/warm")}.querySelector("img").complete && ${item("look/warm")}.querySelector("img").naturalWidth === 320`, 30_000)
      && await js(`document.querySelectorAll("#library .litem").length`) === 16, await js(`$("library") && $("library").textContent.slice(0, 120)`));
    await js(`${item("look/bw")}.click()`); // rb1 is still selected from the form rows
    check("clicking a look puts it on the selected clip's grade, keeping the rest of the grade", await untilFile((tl) => clipIn(tl, "rb1")?.color?.look === "bw" && clipIn(tl, "rb1")?.color?.exposure === 0.5), clipIn(load(), "rb1")?.color);
    await untilPage("bw seen", atRev(load().revision));
    await click("#tab-lib-effect");
    await untilPage("effects", `!!${item("effect/vhs")}`);
    await libDrop("effect/vhs", node("blink"), 0.4);
    check("an effect dragged onto a clip is added to that clip", await untilFile((tl) => (clipIn(tl, "blink")?.effects ?? []).some((e: any) => e.type === "vhs")), clipIn(load(), "blink"));
    await untilPage("vhs seen", atRev(load().revision));
    const titles = (tl: any) => tl.tracks.find((t: any) => t.id === "text").clips.filter((c: any) => c.glow);
    await click("#tab-lib-text");
    await untilPage("text styles", `!!${item("text/neon")}`);
    await libDrop("text/neon", `[].filter.call(document.querySelectorAll(".lane"), function (l) { return l.dataset.track === "text"; })[0]`, 2);
    check("a text style dragged onto a free lane adds a title in that style at the drop time", await untilFile((tl) => titles(tl).length === 1 && Math.abs(Number(titles(tl)[0].start) - 2) < 0.02), load().tracks.find((t: any) => t.id === "text").clips);
    await untilPage("title seen", atRev(load().revision));
    const before = readFileSync(join(dir, "project.json"), "utf8");
    await clickClip("blink");
    await untilPage("blink selected", `$("selinfo").textContent.indexOf("blink on ") === 0`);
    await click("#tab-lib-look");
    await untilPage("looks", `!!${item("look/warm")}`);
    await js(`$("msg").className = ""; ${item("look/warm")}.click()`);
    check("  a look on a text clip is refused by name and changes nothing", await untilPage("refused", `$("msg").className === "err" && $("msg").textContent.indexOf("warm") >= 0`)
      && readFileSync(join(dir, "project.json"), "utf8") === before, await js(`$("msg").textContent`));
    await click("#tab-media");
  }
  // Sounds: the synthesized effects; Listen plays one without touching the project, Add is one add_sound_effect at the playhead
  console.log("sounds");
  {
    const row = (k: string, sel: string) => `#sounds [data-sfx="${k}"] ${sel}`, length = (k: string) => `document.querySelector('${row(k, "input")}')`;
    const lang = (l: string) => js(`$("lang").querySelector('[data-value="${l}"]').click()`);
    await untilPage("the page shows the project as it is", atRev(load().revision));
    await js(`(function(){ var play = HTMLMediaElement.prototype.play; window.__heard = []; window.__unheard = play; HTMLMediaElement.prototype.play = function () { var a = this, p = play.apply(a, arguments); p.then(function () { window.__heard.push({ src: a.src.slice(0, 5), duration: a.duration }); }); return p; }; })()`);
    await click("#tab-sounds");
    check("the Sounds tab lists the four effects, each with a length, Listen and Add", await untilPage("sounds", `document.querySelectorAll("#sounds [data-sfx]").length === 4`)
      && await js(`[].every.call(document.querySelectorAll("#sounds [data-sfx]"), function (li) { return li.querySelector("input") && li.querySelector(".sfxlisten") && li.querySelector(".sfxadd"); })`));
    const rev0 = load().revision;
    await typeIn(length("whoosh"), "0.8");
    await click(row("whoosh", ".sfxlisten"));
    check("Listen plays the effect at the length typed and changes nothing", await untilPage("heard", `window.__heard.length === 1`) && await js(`window.__heard[0].src === "blob:" && Math.abs(window.__heard[0].duration - 0.8) < 0.01`) && load().revision === rev0, await js(`window.__heard`));
    await typeIn(length("whoosh"), "9");
    await js(`$("msg").className = ""`);
    await click(row("whoosh", ".sfxlisten"));
    check("  a length out of range is refused by name", await untilPage("refused", `$("msg").className === "err" && $("msg").textContent.indexOf("0.2 to 2 s") >= 0`), await js(`$("msg").textContent`));
    await typeIn(length("whoosh"), "0.8");
    await seekTo(2);
    await untilPage("seeked", `Math.abs((parseFloat($("ph").style.left) - parseFloat(getComputedStyle($("ruler")).marginLeft)) / ${zoomPps} - 2) < 0.05`);
    const at = await nowT();
    await click(row("whoosh", ".sfxadd"));
    const added = (tl: any) => tl.tracks.find((x: any) => x.id === "sfx")?.clips ?? [];
    check("Add puts it on the sfx track with its peak on the playhead, in one undo step", await untilFile((tl) => tl.revision === rev0 + 1 && added(tl).length === 1)
      && Math.abs(added(load())[0].start + 0.44 - at) < 0.002 && Math.abs(added(load())[0].duration - 0.8) < 0.002, { at, clips: added(load()) });
    await untilPage("added seen", atRev(load().revision));
    await typeIn(length("whoosh"), "");
    await shot("sounds-1440-en");
    await lang("vi");
    await untilPage("vi", `$("tab-sounds").title === "Âm thanh"`);
    await shot("sounds-1440-vi");
    await viewport(360, 768);
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" || $("panel-toggle").click()`);
    await untilPage("panel", `$("sounds").getClientRects().length > 0`);
    check("at 360 px every control of the Sounds tab is inside the screen", await js(`[].every.call(document.querySelectorAll("#sounds input, #sounds button"), function (n) { var r = n.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= 360; }) && $("sounds").scrollWidth <= $("sounds").clientWidth + 1`));
    await shot("sounds-360-vi");
    await lang("en");
    await shot("sounds-360-en");
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" && $("panel-toggle").click()`);
    await viewport(1440);
    await click("#undo");
    check("  one undo takes the effect out", await untilFile((tl) => tl.revision === rev0 + 2 && added(tl).length === 0));
    await untilPage("undo seen", atRev(load().revision));
    // the person's own folder: named, searched without accents, heard, added at the playhead
    const own = join(tmp, "own sounds");
    mkdirSync(join(own, "Tiếng gõ"), { recursive: true });
    ff("-f", "lavfi", "-i", "aevalsrc='0.8*sin(2*PI*900*t)*exp(-(t-0.4)/0.04)*gte(t,0.4)':d=1.2:s=48000", join(own, "Tiếng gõ", "go cua.wav"));
    ff("-f", "lavfi", "-i", "aevalsrc='0.6*(random(0)*2-1)*exp(-mod(t\\,0.5)/0.02)':d=12:s=48000", join(own, "nhip nhanh.wav"));
    writeFileSync(join(own, "notes.txt"), "x");
    const typeAt = (sel: string, v: string) => typeIn(`document.querySelector('${sel}')`, v);
    await typeAt("#sfxfolder", own);
    await click("#mysounds .sfxname");
    check("a folder typed in the tab is catalogued and listed, with what was left out", await untilPage("catalogued", `document.querySelectorAll("#mysounds [data-sound]").length === 2 && $("mysounds").textContent.indexOf("2 of 2") >= 0 && $("mysounds").textContent.indexOf("1 unsupported") >= 0`), await js(`$("mysounds").textContent`));
    await typeAt("#sfxquery", "tieng go");
    await click("#mysounds .sfxfind");
    check("  a search without accents finds it by its subfolder", await untilPage("searched", `document.querySelectorAll("#mysounds [data-sound]").length === 1`));
    await click("#mysounds [data-sound] .sfxlisten");
    check("  Listen plays the file", await untilPage("heard own", `window.__heard.length === 2 && Math.abs(window.__heard[1].duration - 1.2) < 0.01`), await js(`window.__heard`));
    const rev1 = load().revision, t1 = await nowT();
    await click("#mysounds [data-sound] .sfxadd");
    check("  Add lands its hit on the playhead", await untilFile((tl) => tl.revision === rev1 + 1 && added(tl).length === 1) && Math.abs(Number(added(load()).at(-1).start) + 0.4 - t1) < 0.005, { t1, clips: added(load()) });
    await untilPage("own seen", atRev(load().revision));
    await click("#undo");
    await untilFile((tl) => added(tl).length === 0);
    await untilPage("undo seen", atRev(load().revision));
    await typeAt("#sfxquery", "");
    await click("#mysounds .sfxfind");
    await untilPage("both again", `document.querySelectorAll("#mysounds [data-sound]").length === 2`);
    const scrolled = () => js(`$("mysounds").scrollIntoView()`);
    await scrolled(); await shot("mysounds-1440-en");
    await lang("vi"); await untilPage("vi", `$("tab-sounds").title === "Âm thanh"`); await scrolled(); await shot("mysounds-1440-vi");
    await viewport(360, 768);
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" || $("panel-toggle").click()`);
    await untilPage("panel", `$("sounds").getClientRects().length > 0`);
    check("  at 360 px every control of the folder section is inside the screen", await js(`[].every.call(document.querySelectorAll("#mysounds input, #mysounds button"), function (n) { var r = n.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= 360; }) && $("sounds").scrollWidth <= $("sounds").clientWidth + 1`));
    await scrolled(); await shot("mysounds-360-vi");
    await lang("en"); await scrolled(); await shot("mysounds-360-en");
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" && $("panel-toggle").click()`);
    await viewport(1440);
    await click("#mysounds .sfxforget");
    check("  forgetting the folder empties the list and leaves its files", await untilPage("forgotten", `document.querySelectorAll("#mysounds [data-sound]").length === 0`) && existsSync(join(own, "nhip nhanh.wav")));
    // more files than one search measures: the page says how far it got and asks on by itself
    const big = join(tmp, "many sounds");
    mkdirSync(big);
    for (let i = 0; i < 9; i++) copyFileSync(join(own, "Tiếng gõ", "go cua.wav"), join(big, `knock ${i}.wav`));
    await js(`window.__measuring = []; new MutationObserver(function () { var n = document.querySelector("#mysounds .sfxmeasuring"); if (n && window.__measuring.indexOf(n.textContent) < 0) window.__measuring.push(n.textContent); }).observe($("mysounds"), { subtree: true, childList: true, characterData: true })`);
    // the last file's probe waits for the gate, so the page stays at its last step while it is looked at
    const gate = join(tmp, "probe-gate"), probeBin = join(tmp, "probe-bin"), path0 = process.env.PATH;
    fakeBin(probeBin, "ffprobe", `const fs = await import("node:fs");
for (let i = 0; i < 6000 && process.argv.at(-1).endsWith("knock 8.wav") && fs.existsSync(${JSON.stringify(gate)}); i++) await new Promise((r) => setTimeout(r, 10));
${passThrough(realBin("ffprobe"))}`);
    writeFileSync(gate, "");
    process.env.PATH = probeBin + delimiter + path0;
    await typeAt("#sfxfolder", big);
    await click("#mysounds .sfxname");
    await untilPage("one left", `(document.querySelector("#mysounds .sfxmeasuring") || {}).textContent === ${JSON.stringify(t("mySoundsMeasuring", 8, 1))}`);
    await scrolled(); await shot("mysounds-measuring-1440-en");
    await viewport(360, 768);
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" || $("panel-toggle").click()`);
    await untilPage("panel", `$("sounds").getClientRects().length > 0`);
    await scrolled(); await shot("mysounds-measuring-360-en");
    await js(`$("panel-toggle").getAttribute("aria-expanded") === "true" && $("panel-toggle").click()`);
    await viewport(1440);
    rmSync(gate);
    check("  a folder that takes several searches fills by itself, showing how far it got", await untilPage("all measured", `document.querySelectorAll("#mysounds [data-sound]").length === 9 && !document.querySelector("#mysounds .sfxmeasuring")`)
      && (await js(`window.__measuring.join(";")`)) === `${t("mySoundsMeasuring", 4, 5)};${t("mySoundsMeasuring", 8, 1)}`, await js(`[window.__measuring, $("mysounds").textContent]`));
    process.env.PATH = path0;
    await click("#mysounds .sfxforget");
    await untilPage("forgotten", `document.querySelectorAll("#mysounds [data-sound]").length === 0`);
    await untilPage("undo seen", atRev(load().revision));
    await js(`HTMLMediaElement.prototype.play = window.__unheard`);
    await click("#tab-media");
  }
  // Templates: each template's args as a form; Build is one apply_template (one undo step); a missing required arg is refused by name and the dialog stays open
  console.log("templates");
  {
    mkdirSync(join(dir, "media"), { recursive: true });
    ff("-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.03)\\,sin(2*PI*1000*t)\\,0):s=22050:d=6", join(dir, "media", "tplbeat.wav"));
    await applyLatest(dir, [{ op: "import_media", path: join(dir, "media", "tplbeat.wav") }]);
    await untilPage("beat seen", atRev(load().revision));
    const beatId = Object.keys(load().assets).find((k) => String(load().assets[k].path).endsWith("tplbeat.wav"))!;
    const mainOf = (tl: any) => tl.tracks.find((t: any) => t.id === "main").clips as any[];
    const ends = (tl: any) => mainOf(tl).reduce((e: number, c: any) => Math.max(e, c.start + c.duration), 0);
    await click("#tab-templates");
    await js(`document.querySelector('[data-template="quote"]').click()`);
    check("a template opens a dialog with its args", await untilPage("quote dialog", `$("tpl").open && !!$("tpl").querySelector('[name="text"]') && !!$("tpl").querySelector('[data-arg="background"] [role="combobox"]')`));
    const revQ = load().revision;
    await click("#tgo");
    check("  Build without a required arg is refused by name inside the dialog, changes nothing and keeps it open", await untilPage("refused", `!!$("terr") && $("tpl").contains($("terr")) && $("terr").textContent.indexOf("text") >= 0 && $("tpl").open`)
      && load().revision === revQ, await js(`$("terr") && $("terr").textContent`));
    await dialogShort("tpl");
    await js(`__set($("tpl").querySelector('[name="text"]'), "Stay hungry")`);
    const endQ = ends(resolved(load())); // before Build: the end of main the section follows
    const tplFillers = fillUndo(dir); // Build at a full undo stack: its message says the oldest entry went
    await click("#tgo");
    const quoted = (tl: any) => tl.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.text === "\u201cStay hungry\u201d");
    check("  with it filled in, Build adds the template's clips in one step and closes the dialog", await untilFile((tl) => tl.revision === revQ + 1 && quoted(tl).length === 1)
      && await untilPage("closed", `!$("tpl").open`), quoted(load()));
    check("  and at a full undo stack its message says the oldest history entry was deleted", await untilPage("template notice", `${droppedMsg(revQ + 1)}`), await js(`$("msg").textContent`));
    for (const f of tplFillers) rmSync(f, { force: true });
    check("  on a timeline with clips the quote is a section after main's end: its text starts 0.4 s into it", Math.abs(quoted(load())[0].start - (endQ + 0.4)) < 1e-6, { start: quoted(load())[0].start, endQ });
    await untilPage("quote seen", atRev(load().revision));
    await click("#undo");
    check("  and one undo takes the whole template out", await untilFile((tl) => tl.revision === revQ + 2 && quoted(tl).length === 0), load().revision);
    await untilPage("undo seen", atRev(load().revision));
    const pic = Object.keys(load().assets).find((k) => ["video", "image"].includes(load().assets[k].kind))!, nAssets = Object.keys(load().assets).length, revS = load().revision;
    const music = (tl: any) => tl.tracks.find((t: any) => t.id === "music")?.clips.filter((c: any) => c.asset === beatId) ?? [];
    const before = resolved(load()), lens = mainOf(before).map((c: any) => c.duration), endS = ends(before);
    await js(`document.querySelector('[data-template="slideshow"]').click()`);
    await untilPage("slideshow dialog", `$("tpl").open && !!$("tpl").querySelector('input[data-asset="${pic}"]')`);
    await js(`$("tpl").querySelector('input[data-asset="${pic}"]').click()`);
    await pick(`$("tpl").querySelector('[data-arg="music"] [role="combobox"]')`, "tplbeat.wav");
    await typeIn(`$("tpl").querySelector('[data-arg="seconds"] input')`, "4");
    await typeIn(`$("tpl").querySelector('[data-arg="seconds"] input')`, ""); // cleared: the template's own 2.5 s
    await click("#tgo");
    check("  slideshow from a picked pool asset and pool music (by asset id): the music bed, no asset imported twice",
      await untilFile((tl) => tl.revision === revS + 1 && music(tl).length === 1) && Object.keys(load().assets).length === nAssets, { music: music(load()), assets: Object.keys(load().assets).length, nAssets });
    const after = resolved(load()), added = mainOf(after).slice(lens.length);
    check("  it is a section after main's end: the clips already there keep their lengths, the music and the new clip start where main ended, a cleared seconds field is the default 2.5 s",
      lens.every((d: number, i: number) => mainOf(after)[i].duration === d) && added.length === 1 && added[0].duration === 2.5 && Math.abs(added[0].start - endS) < 1e-6 && Math.abs(music(after)[0].start - endS) < 1e-6,
      { lens, now: mainOf(after).map((c: any) => c.duration), added, endS, music: music(after) });
    await untilPage("slideshow seen", atRev(load().revision));
    await click("#tab-media");
  }
  // Motion compositions: a rail tab of stills (one per composition), a dialog of the composition's params that adds it at the playhead in one undo step, and an Edit motion button that rebuilds its layers under the same ids
  console.log("motion");
  {
    const item = (k: string) => `document.querySelector('[data-lib="motion/${k}"]')`;
    const comps = (tl: any) => tl.tracks.flatMap((x: any) => x.clips).filter((c: any) => c.composition);
    await click("#tab-lib-motion");
    check("the Motion tab shows each composition with a rendered still", await untilPage("motion stills", `!!${item("kinetic_title")} && [].every.call(document.querySelectorAll("#library .litem img"), function (i) { return i.complete && i.naturalWidth === 320; })`, 60_000)
      && await js(`document.querySelectorAll("#library .litem").length`) === 3, await js(`$("library") && $("library").textContent.slice(0, 120)`));
    await shot("motion-library-en");
    await seekTo(parseFloat(await js(`$("dur").textContent`)) + 0.5); // the end: the new clip lands past every other clip, so a click on it is not on a clip drawn over it
    const rev0 = load().revision;
    await js(`${item("lower_third")}.click()`);
    check("clicking one opens its params dialog without changing the project", await untilPage("dialog", `$("mot").open && !!$("mot").querySelector('[name="name"]')`) && load().revision === rev0);
    await click("#mgo");
    check("  Add without a required param is refused by name inside the dialog, nothing changes, the dialog stays open", await untilPage("refused", `!!$("merr") && $("mot").contains($("merr")) && $("merr").textContent.indexOf("name") >= 0 && $("mot").open`) && load().revision === rev0, await js(`$("merr") && $("merr").textContent`));
    await js(`__set($("mot").querySelector('[name="name"]'), "Nguyễn Thị Hương")`);
    await js(`__set($("mot").querySelector('[name="role"]'), "Huấn luyện viên")`);
    await shot("motion-dialog-en");
    await dialogShort("mot");
    await click("#mgo");
    check("  with a name it adds one composition at the playhead in one step and closes the dialog", await untilFile((tl) => tl.revision === rev0 + 1 && comps(tl).length === 1 && comps(tl)[0].composition.params.name === "Nguyễn Thị Hương") && await untilPage("closed", `!$("mot").open`), comps(load()));
    const id = comps(load())[0].id, layers0 = JSON.stringify(comps(load())[0].tracks[0].clips.map((c: any) => c.id));
    await untilPage("motion seen", atRev(load().revision));
    // the playhead sat inside an older title on the same lane, which is drawn over the new clip: move the new one past the lane's other clips so a click reaches it
    const clear = Math.ceil(Math.max(...resolved(load()).tracks.find((x: any) => x.id === "text")!.clips.filter((c: any) => c.id !== id).map((c: any) => c.start + c.duration))) + 0.5;
    await applyLatest(dir, [{ op: "update_clip", id, set: { start: clear } }]);
    await untilPage("moved seen", atRev(load().revision));
    await clickClip(id);
    check("  the compound shows an Edit motion button", await untilPage("edit button", `$("motc").style.display === ""`));
    await click("#motc");
    check("  Edit motion opens the dialog with the stored params", await untilPage("edit dialog", `$("mot").open && $("mot").querySelector('[name="role"]').value === "Huấn luyện viên"`));
    await js(`__set($("mot").querySelector('[name="role"]'), "Đạo diễn")`);
    await click("#mgo");
    check("  Save rebuilds the layers under the same ids with the new role", await untilFile((tl) => tl.revision === rev0 + 3 && comps(tl)[0].composition.params.role === "Đạo diễn" && JSON.stringify(comps(tl)[0].tracks[0].clips.map((c: any) => c.id)) === layers0), comps(load())[0]?.composition);
    await untilPage("edit seen", atRev(load().revision));
    await click("#undo");
    check("  one undo puts the old role back", await untilFile((tl) => tl.revision === rev0 + 4 && comps(tl)[0].composition.params.role === "Huấn luyện viên"));
    await untilPage("undo seen", atRev(load().revision));
    await lang("vi");
    check("in Vietnamese the tab, the hint and the dialog buttons are translated", await untilPage("vi", `$("tab-lib-motion").title === "Chuyển động" && $("library").textContent.indexOf("Chuyển động là chữ hoặc ảnh") === 0`));
    await shot("motion-library-vi");
    await clickClip(id);
    await click("#motc");
    await untilPage("vi dialog", `$("mot").open`);
    check("  the dialog's button reads Lưu", await js(`$("mgo").textContent`) === "Lưu", await js(`$("mgo").textContent`));
    await shot("motion-dialog-vi");
    await js(`$("mot").querySelector("button").click()`);
    await lang("en");
    // a locked track: the dialog's save is refused by the server with the same error as any edit
    await applyLatest(dir, [{ op: "update_track", id: comps(load())[0] && "text", set: { locked: true } }]);
    await untilPage("locked seen", atRev(load().revision));
    await clickClip(id);
    await click("#motc");
    await untilPage("dialog again", `$("mot").open`);
    await js(`__set($("mot").querySelector('[name="role"]'), "Khoá")`);
    const revL = load().revision;
    await click("#mgo");
    check("on a locked track Save is refused as locked, inside the dialog, and the project is unchanged", await untilPage("locked", `!!$("merr") && /locked/.test($("merr").textContent)`) && load().revision === revL, await js(`$("merr") && $("merr").textContent`));
    await js(`$("mot").querySelector("button").click()`);
    await applyLatest(dir, [{ op: "update_track", id: "text", set: { locked: false } }]);
    await untilPage("unlocked seen", atRev(load().revision));
    // clearing an optional field in an edit removes what it made
    await clickClip(id);
    await click("#motc");
    await untilPage("clear dialog", `$("mot").open && $("mot").querySelector('[name="role"]').value === "Huấn luyện viên"`);
    await js(`__set($("mot").querySelector('[name="role"]'), "")`);
    await click("#mgo");
    check("clearing the role in Edit motion removes the role layer and the param", await untilFile((tl) => { const c = comps(tl)[0]; return c.composition.params.role === undefined && !c.tracks[0].clips.some((l: any) => l.id.endsWith("_role")); }), JSON.stringify(comps(load())[0]?.composition));
    await untilPage("cleared seen", atRev(load().revision));
    // a dialog binds the revision it opened at: an edit saved meanwhile (an agent over MCP) makes Save a conflict, and nothing of it is overwritten
    await clickClip(id);
    await click("#motc");
    await untilPage("stale dialog", `$("mot").open`);
    await applyLatest(dir, [{ op: "update_composition", id, params: { name: "Agent đã sửa" } }]);
    const revAgent = load().revision;
    await js(`__set($("mot").querySelector('[name="role"]'), "Của trình duyệt")`);
    await click("#mgo");
    check("Save after an agent edited the same composition is a conflict shown in the dialog, and the agent's edit stays", await untilPage("conflict", `!!$("merr") && $("mot").open`) && load().revision === revAgent && comps(load())[0].composition.params.name === "Agent đã sửa" && comps(load())[0].composition.params.role === undefined, await js(`$("merr") && $("merr").textContent`));
    await js(`$("mot").querySelector("button").click()`);
    await untilPage("agent edit seen", atRev(load().revision));
    // the photo picker names an imported image, and the composition is built from that asset
    const imgId = Object.entries(load().assets).find(([, a]: any) => a.kind === "image")![0];
    await seekTo(parseFloat(await js(`$("dur").textContent`)) + 0.5);
    const revP = load().revision;
    await js(`${item("photo_reveal")}.click()`);
    await untilPage("photo dialog", `$("mot").open && !!$("mot").querySelector('[data-arg="src"] [role="combobox"]')`);
    await pick(`$("mot").querySelector('[data-arg="src"] [role="combobox"]')`, "p.jpg");
    await js(`__set($("mot").querySelector('[name="caption"]'), "Ảnh từ thư viện")`);
    await click("#mgo");
    check("photo_reveal from an imported asset picked in the dialog is added with that asset, no path", await untilFile((tl) => tl.revision === revP + 1 && comps(tl).some((c: any) => c.composition.name === "photo_reveal" && c.composition.params.src === imgId && c.tracks[0].clips.some((l: any) => l.asset === imgId))) && await untilPage("photo closed", `!$("mot").open`), JSON.stringify(comps(load()).map((c: any) => c.composition)));
    await untilPage("photo seen", atRev(load().revision));
    // Vietnamese: labels, help text and option names of the whole dialog
    await lang("vi");
    await js(`${item("kinetic_title")}.click()`);
    await untilPage("vi title dialog", `$("mot").open && !!$("mot").querySelector('[name="unit"]')`);
    const viText = await js(`$("mot").textContent`);
    check("in Vietnamese the dialog's labels and instructions are Vietnamese, not English", /Tiêu đề chuyển động/.test(viText) && /Độ trễ/.test(viText) && !/rise into place|seconds between|text colour|The title/i.test(viText), viText.slice(0, 200));
    await js(`$("mot").querySelector("button").click()`);
    await lang("en");
  }
  // The transcript: a clip's words from the engine (a stand-in here); a click seeks, shift-click picks a run, Cut removes their stretch with one remove_range, undo puts it back
  console.log("transcript");
  {
    const bin = join(tmp, "asr-bin"), model = join(tmp, "asr.bin"), talk = join(media, "talk.mp4");
    writeFileSync(model, "");
    const asr = (json: string) => fakeBin(bin, "whisper-cli", `${ARGS}if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify(json)});`);
    asr('{"transcription":[{"text":" one","offsets":{"from":200,"to":600}},{"text":" two","offsets":{"from":1000,"to":1400}},{"text":" three","offsets":{"from":2000,"to":2400}}]}');
    const env = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
    process.env.PATH = `${bin}${delimiter}${env.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = model;
    try {
      ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=3", "-f", "lavfi", "-i", "sine=frequency=300:duration=3", "-shortest", "-pix_fmt", "yuv420p", talk);
      await applyLatest(dir, [{ op: "add_clip", track: "overlay", src: talk, id: "talk", at: 20, duration: 3 }]);
      await untilPage("talk seen", atRev(load().revision));
      const talkAsset = clipIn(load(), "talk").asset;
      await clickClip("talk");
      await click("#tab-transcript");
      await click("#txgo");
      const words = `[].map.call(document.querySelectorAll("#words .word"), function (w) { return w.textContent; }).join()`;
      check("Transcribe shows the selected clip's words", await untilPage("words", `${words} === "one,two,three"`, 30_000), await js(`$("transcript").textContent`));
      await js(`document.querySelectorAll("#words .word")[1].click()`);
      await untilPage("seek", `$("time").textContent.indexOf("21.0") >= 0`);
      check("  clicking a word seeks to it on the timeline", Math.abs(await nowT() - 21) < 0.02, await nowT());
      await js(`document.querySelectorAll("#words .word")[2].dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }))`);
      const revCut = load().revision;
      await js(`document.querySelectorAll("#words .word")[2].focus()`);
      const modDel = [...await modKey("Backspace"), ...await modKey("Delete")];
      await sleep(300); // a cut posts /api/transcript, then /api/ops: the revision half may miss a slow one, defaultPrevented pins it
      check("  Backspace or Delete with Cmd, Ctrl or Alt on picked words stays the browser's: not cancelled, nothing cut", modDel.every(([, cancelled]) => !cancelled) && load().revision === revCut, { modDel, rev: load().revision, revCut });
      await click("#txcut");
      const parts = (tl: any) => tl.tracks.find((t: any) => t.id === "overlay").clips.filter((c: any) => c.asset === talkAsset);
      check("  shift-click picks the run and Cut removes exactly its stretch: the clip plays 0..1 s and 2.4..3 s of its media, back to back", await untilFile((tl) => tl.revision === revCut + 1)
        && JSON.stringify(parts(load()).map((c: any) => [c.in ?? 0, c.duration, c.start])) === JSON.stringify([[0, 1, 20], [2.4, 0.6, 21]]), parts(load()));
      await untilPage("cut seen", atRev(load().revision));
      await click("#undo");
      check("  and undo restores the whole clip", await untilFile((tl) => tl.revision === revCut + 2 && parts(tl).length === 1 && parts(tl)[0].duration === 3), parts(load()));
      await untilPage("undo seen", atRev(load().revision));
      // the words cut out beside a clip are offered back: choosing one restores that stretch; a word cut further off is only outside the clip
      await js(`document.querySelectorAll("#words .word")[1].click()`);
      await click("#txcut");
      await untilFile((tl) => tl.revision === revCut + 3);
      await untilPage("cut again seen", atRev(load().revision));
      await clickClip("talk");
      const offered = `[].map.call(document.querySelectorAll("#words .word"), function (w) { return [w.textContent, w.classList.contains("cut"), w.disabled, w.getAttribute("aria-label")]; })`;
      check("  the word cut out beside the clip is offered back, by name and by outline, and the panel says how many", await untilPage("offered", `!!$("txcutout") && !!document.querySelector("#words .word.cut")`)
        && JSON.stringify(await js(offered)) === JSON.stringify([["one", false, false, null], ["two", true, false, "two, " + t("txRestore")], ["three", false, true, null]])
        && (await js(`$("txcutout").textContent`)) === t("txCutOut", 1) && (await js(`getComputedStyle(document.querySelector("#words .word.cut")).borderTopStyle`)) === "dashed", await js(offered));
      for (const l of ["en", "vi"]) for (const w of [1440, 360]) {
        await js(`$("lang").querySelector('[data-value="${l}"]').click()`); await viewport(w);
        await clickClip("talk"); await click("#tab-transcript");
        await untilPage("words at " + w, `!!document.querySelector("#words .word.cut")`);
        check(`  the offer fits the screen (${l}, ${w} px)`, await js(`[$("txcutout"), document.querySelector("#words .word.cut")].every(function (n) { var b = n.getBoundingClientRect(); return b.width > 0 && b.left >= 0 && b.right <= innerWidth + 1 && n.scrollWidth <= n.clientWidth + 1; })`));
        await shot(`restore-${l}-${w}`);
      }
      await js(`$("lang").querySelector('[data-value="en"]').click()`); await viewport(1440);
      await clickClip("talk"); await click("#tab-transcript");
      await untilPage("words back", `!!document.querySelector("#words .word.cut")`);
      await js(`document.querySelector("#words .word.cut").focus()`);
      await ENTER();
      check("  choosing it (from the keyboard) restores the stretch in one revision: one whole clip again", await untilFile((tl) => tl.revision === revCut + 4 && parts(tl).length === 1 && parts(tl)[0].duration === 3), parts(load()));
      await untilPage("restore seen", atRev(load().revision));
      // plain Delete on picked words is the page's: it cuts the same stretch as the button
      await js(`document.querySelectorAll("#words .word")[1].click()`);
      await js(`document.querySelectorAll("#words .word")[2].dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }))`);
      const plainDel = await js(`(function(){ var w = document.querySelectorAll("#words .word")[2]; w.focus(); var e = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }); w.dispatchEvent(e); return e.defaultPrevented; })()`);
      check("  plain Delete on picked words cuts them, as Cut does", plainDel === true && await untilFile((tl) => tl.revision === revCut + 5)
        && JSON.stringify(parts(load()).map((c: any) => [c.in ?? 0, c.duration, c.start])) === JSON.stringify([[0, 1, 20], [2.4, 0.6, 21]]), { plainDel, parts: parts(load()) });
      await untilPage("delete cut seen", atRev(load().revision));
      await click("#undo");
      check("  and undo restores the clip the Delete cut", await untilFile((tl) => tl.revision === revCut + 6 && parts(tl).length === 1 && parts(tl)[0].duration === 3), parts(load()));
      await untilPage("undo seen", atRev(load().revision));
      // several cuts in one voice clip: the pieces close up, and every stretch cut out is offered back beside its piece and restores
      {
        const memo = join(media, "memo.wav");
        ff("-f", "lavfi", "-i", "sine=frequency=250:duration=5", memo);
        asr(JSON.stringify({ transcription: ["one", "two", "three", "four", "five"].map((w, i) => ({ text: " " + w, offsets: { from: i * 1000 + 200, to: i * 1000 + 600 } })) }));
        await applyLatest(dir, [{ op: "add_clip", track: "voice", src: memo, id: "memo", at: 20, duration: 5 }]);
        await untilPage("memo seen", atRev(load().revision));
        const memoAsset = clipIn(load(), "memo").asset, rev = load().revision;
        const pieces = (tl: any) => tl.tracks.find((t: any) => t.id === "voice").clips.filter((c: any) => c.asset === memoAsset);
        const unbroken = (list: any[]) => list.every((c, i) => !i || Math.abs(c.start - list[i - 1].start - list[i - 1].duration) < 1e-4);
        await clickClip("memo"); await click("#tab-transcript");
        await untilPage("memo can be transcribed", `!!$("txgo")`);
        await click("#txgo");
        await untilPage("memo words", `${words} === "one,two,three,four,five"`, 30_000);
        for (const [n, i] of [3, 1].entries()) {
          await clickClip("memo"); await click("#tab-transcript");
          await js(`document.querySelectorAll("#words .word")[${i}].click()`);
          await click("#txcut");
          await untilFile((tl) => tl.revision === rev + n + 1);
          await untilPage("memo cut " + n, atRev(load().revision));
        }
        const left = pieces(load());
        check("  two cuts in one voice clip leave three pieces with no hole between them", left.length === 3 && unbroken(left) && left[2].start + left[2].duration < 24.5, left);
        const cutWordsShown = `[].map.call(document.querySelectorAll("#words .word.cut"), function (w) { return w.textContent; }).join()`;
        await clickClip(left[1].id); await click("#tab-transcript");
        check("  the piece between them offers both stretches back", await untilPage("both", `${cutWordsShown} === "two,four"`) && (await js(`$("txcutout").textContent`)) === t("txCutOut", 2), await js(cutWordsShown));
        await js(`document.querySelectorAll("#words .word.cut")[1].click()`);
        await untilFile((tl) => tl.revision === rev + 3);
        await untilPage("first restore", atRev(load().revision));
        check("  restoring the later one leaves two pieces, still with no hole, the second playing 1.6..5 s of its media", pieces(load()).length === 2 && unbroken(pieces(load())) && Math.abs(pieces(load())[1].in - 1.6) < 1e-3 && Math.abs(pieces(load())[1].duration - 3.4) < 1e-3, pieces(load()));
        check("  and the other stretch is still offered", await untilPage("one left", `${cutWordsShown} === "two"`), await js(cutWordsShown));
        await js(`document.querySelector("#words .word.cut").click()`);
        check("  restoring it gives back the whole clip", await untilFile((tl) => tl.revision === rev + 4 && pieces(tl).length === 1 && pieces(tl)[0].duration === 5 && pieces(tl)[0].start === 20), pieces(load()));
        await untilPage("second restore", atRev(load().revision));
        await clickClip("talk"); await click("#tab-transcript");
        await untilPage("talk words again", `${words} === "one,two,three"`);
      }
      // the source is replaced in place (another recording, other words): a cut with the words loaded before is refused and the words are refreshed
      asr('{"transcription":[{"text":" four","offsets":{"from":300,"to":700}},{"text":" five","offsets":{"from":1500,"to":1900}}]}');
      ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=3", "-f", "lavfi", "-i", "sine=frequency=500:duration=3", "-shortest", "-pix_fmt", "yuv420p", talk);
      const revStale = load().revision;
      await js(`document.querySelectorAll("#words .word")[0].click()`);
      await click("#txcut");
      check("  after the source was replaced, Cut changes nothing: it says so and shows the new words", await untilPage("stale", `${words} === "four,five" && $("msg").className === "err"`, 30_000)
        && load().revision === revStale, [await js(words), await js(`$("msg").textContent`), load().revision, revStale]);
      // the rough cut: filler words, long pauses and takes said again as one list; nothing is cut until it is applied
      const speak = (said: [string, number, number][]) => asr(JSON.stringify({ transcription: said.map(([text, from, to]) => ({ text: " " + text, offsets: { from, to } })) }));
      const bursts = [[0.2, 0.6], [0.9, 1.2], [1.5, 1.9], [2.2, 2.9], [3.2, 3.5]];
      const record = (name: string, gate: number[][], seconds = 4) => ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=" + seconds, "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*440*t)*(${gate.map(([a, b]) => `between(t,${a},${b})`).join("+")})':s=48000:d=${seconds}`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(media, name));
      const open = async (id: string, name: string, at: number, duration = 4) => {
        await applyLatest(dir, [{ op: "add_clip", track: "overlay", src: join(media, name), id, at, duration }]);
        await untilPage(id + " seen", atRev(load().revision));
        await clickClip(id);
        await click("#txgo");
      };
      const piecesOf = (tl: any, asset: string) => tl.tracks.find((x: any) => x.id === "overlay").clips.filter((c: any) => c.asset === asset);
      const listed = `[].map.call(document.querySelectorAll("#rough .rccut"), function (n) { return [n.getAttribute("data-kind"), n.querySelector("input").checked]; })`;
      const apply = `$("rcapply") && [$("rcapply").textContent, $("rcapply").disabled || $("rcapply").getAttribute("aria-disabled") === "true"]`;
      const tick = (i: number) => js(`document.querySelectorAll("#rough .rccut input")[${i}].click()`);
      const suggest = async (id: string) => { await clickClip(id); await click("#tab-transcript"); await untilPage("suggest offered", `!!$("txrough")`); await click("#txrough"); return untilPage("list", `!!$("rough") && !!($("rcapply") || $("rcnone"))`, 30_000); };

      speak([["so", 200, 400], ["uhm", 400, 600], ["um", 900, 1200], ["uh", 1500, 1900], ["hmm", 2200, 2550], ["yes", 2550, 2900], ["ờm", 3200, 3500]]);
      record("fillers.mp4", bursts);
      await open("fillers", "fillers.mp4", 30);
      check("  once the words are there the panel offers to suggest cuts, in place of a filler button and its marks", await untilPage("offer", `!!$("txrough")`, 30_000) && await js(`!$("txfill") && !document.querySelector("#words .word.fill, #words .word.kept")`), await js(`$("transcript").textContent`));
      const asset = clipIn(load(), "fillers").asset, before = load().revision;
      const said = await api.suggestCuts(dir, "fillers");
      check("  asking lists what the server suggests, every plain cut ticked, and changes nothing", await suggest("fillers") && said.cuts.length === 2 && JSON.stringify(await js(listed)) === JSON.stringify(said.cuts.map((x) => [x.kind, true]))
        && JSON.stringify(await js(apply)) === JSON.stringify([t("rcApply", 2), false]) && load().revision === before, [said.cuts, await js(listed), await js(`$("transcript").textContent`)]);
      check("  each cut says its kind, where it is, its words and why", (await js(`[].map.call(document.querySelectorAll("#rough .rccut"), function (n) { return n.textContent; })`)).every((x: string, i: number) => x.includes(t("rcWhy_filler")) && x.includes(said.cuts[i]!.text!) && /\d:\d\d\.\d/.test(x)), await js(`$("rough").textContent`));
      check("  what was found but is not proposed is there too, with why", (await js(`$("rcnot").textContent`)).includes(t("rcNot_no_pause")) && said.not_proposed.length === 2, await js(`$("rcnot") && $("rcnot").textContent`));
      await tick(0);
      check("  unticking one takes it out of the count", JSON.stringify(await js(apply)) === JSON.stringify([t("rcApply", 1), false]), await js(apply));
      const left = 4 - said.cuts[1]!.saves_seconds, total = (tl: any) => piecesOf(tl, asset).reduce((n: number, c: any) => n + c.duration, 0);
      await click("#rcapply");
      check("  Apply cuts the ticked ones only, in one revision, and the list closes", await untilFile((tl) => tl.revision === before + 1 && piecesOf(tl, asset).length === 2 && Math.abs(total(tl) - left) < 0.01) && await untilPage("closed", `!$("rough")`), piecesOf(load(), asset));
      await untilPage("rough applied seen", atRev(load().revision));
      await click("#undo");
      check("  and one undo restores the clip", await untilFile((tl) => tl.revision === before + 2 && piecesOf(tl, asset).length === 1 && piecesOf(tl, asset)[0].duration === 4), piecesOf(load(), asset));
      await untilPage("rough undo seen", atRev(load().revision));
      // the source replaced while the list is open: the revision is the same, the words are not
      await suggest("fillers");
      speak([["new", 200, 600], ["um", 900, 1200], ["words", 1500, 1900]]);
      record("fillers.mp4", bursts.slice(0, 3));
      const stale = load().revision;
      await click("#rcapply");
      check("  after the source was replaced, Apply changes nothing and says so", await untilPage("stale list", `!!$("rcstale") && $("rcapply").getAttribute("aria-disabled") === "true"`, 30_000) && load().revision === stale, [await js(`$("transcript").textContent`), load().revision, stale]);
      await click("#rcagain");
      check("    and looking again lists the new recording's cuts", await untilPage("new list", `!$("rcstale") && JSON.stringify(${listed}) === '[["filler",true],["silence",true]]'`, 30_000), await js(listed));
      await click("#rcclose");

      speak([["plain", 200, 600], ["talk", 900, 1200]]);
      record("plain.mp4", bursts.slice(0, 2), 1.3);
      await js(`window.__fetch = window.fetch; window.fetch = function (url, o) { return url === "/api/speech-runs" ? Promise.reject(new Error("held")) : window.__fetch(url, o); }`);
      await open("plain", "plain.mp4", 36, 1.3);
      check("  pauses that cannot be read leave the words usable and offer to look again, with the suggestions still there", await untilPage("runs failed", `${words} === "plain,talk" && !!$("txruns") && !!$("txrough")`, 30_000), await js(`$("transcript").textContent`));
      await js(`window.fetch = window.__fetch`);
      await click("#txruns");
      await untilPage("runs read", `!$("txruns")`, 30_000);
      for (const l of ["en", "vi"]) {
        await js(`$("lang").querySelector('[data-value="${l}"]').click()`);
        await suggest("plain");
        check(`  with nothing worth cutting it says so and offers nothing to apply (${l})`, await js(`!!$("rcnone") && !$("rcapply") && !document.querySelector("#rough .rccut") && !!$("rcclose")`), await js(`$("transcript").textContent`));
        await js(`$("msg").textContent = ""; $("msg").className = ""`); // the refused pause read above is not part of this picture
        if (l === "vi") await shot("rough-none-vi");
        await click("#rcclose");
      }
      await js(`$("lang").querySelector('[data-value="en"]').click()`);

      // no pause between the two tries: the cut is a doubtful one
      speak([["Nước", 200, 500], ["dùng", 500, 800], ["phải", 800, 1100], ["trong", 1100, 1400], ["và", 1400, 1700], ["nước", 1700, 2000], ["dùng", 2000, 2300], ["phải", 2300, 2600], ["trong", 2600, 2900], ["và", 2900, 3200], ["ngọt.", 3200, 3500]]);
      record("doubt.mp4", [[0.2, 3.5]]);
      await open("doubt", "doubt.mp4", 40);
      await untilPage("doubt words", `!!$("txrough")`, 30_000);
      const unsure = await api.suggestCuts(dir, "doubt");
      check("  a cut with no pause around it starts unticked, marked apart from the others in words", await suggest("doubt") && unsure.cuts.length === 1 && unsure.cuts[0]!.approximate === true
        && JSON.stringify(await js(listed)) === JSON.stringify([["take", false]]) && await js(`!!document.querySelector("#rough .rccut[data-doubt] .rcdoubt")`) && (await js(`document.querySelector("#rough .rcdoubt").textContent`)).includes(t("rcDoubt"))
        && JSON.stringify(await js(apply)) === JSON.stringify([t("rcApply", 0), true]), [unsure.cuts, await js(listed), await js(`$("transcript").textContent`)]);
      await click("#rcclose");

      // a filler inside a take: it goes with the take while that is ticked, and stands alone when the take is left in
      const inside: [number, number, string][] = [[0.3, 1.1, "Hôm nay mình"], [1.7, 2.1, "ờ"], [2.7, 3.3, "sẽ nói"], [3.9, 5.9, "hôm nay mình sẽ nói về cà phê."]];
      record("inside.mp4", inside.map(([a, z]) => [a, z]), 6.5);
      {
        const { asrIdentity } = await import("../src/analyze.ts"), { transcriptFile } = await import("../src/catalog.ts");
        const at = transcriptFile(dir, join(media, "inside.mp4"));
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, JSON.stringify({ language: "vi", words: inside.flatMap(([a, z, text]) => text.split(" ").map((word, i, list) => ({ text: word, start: a + ((z - a) * i) / list.length, end: a + ((z - a) * (i + 1)) / list.length }))), ...asrIdentity() }));
      }
      await open("inside", "inside.mp4", 48, 6.5);
      await untilPage("inside words", `!!$("txrough")`, 30_000);
      const held = await api.suggestCuts(dir, "inside");
      const second = `(function(){var n=document.querySelectorAll("#rough .rccut")[1],i=n.querySelector("input");return [i.checked, i.disabled || i.getAttribute("aria-disabled") === "true", n.textContent.indexOf(${JSON.stringify(t("rcWithin", 1))}) >= 0]})()`;
      const totalled = (n: number, s: number) => `$("rctotal").textContent === ${JSON.stringify(t("rcSaves", n, s.toFixed(1)))}`;
      check("  a filler inside a ticked take shows as going with it, and its time is counted once", await suggest("inside") && held.cuts.length === 2 && held.cuts[1]!.within === 1
        && JSON.stringify(await js(second)) === "[true,true,true]" && await js(totalled(2, held.cuts[0]!.saves_seconds)), [held.cuts, await js(`$("transcript").textContent`)]);
      await tick(0);
      check("    with the take left in, the filler is the person's own choice and is all that would go", JSON.stringify(await js(second)) === "[true,false,false]" && await js(totalled(1, held.cuts[1]!.saves_seconds)), [await js(second), await js(`$("rctotal").textContent`)]);
      await click("#rcclose");

      // repeated takes: a sentence begun three times, a second one twice, a filler, and a long stretch of ordinary speech after them
      {
        const { asrIdentity } = await import("../src/analyze.ts"), { transcriptFile } = await import("../src/catalog.ts");
        const lines: [string, number, number][] = [["Hôm nay mình", 0.2, 1.4], ["Hôm nay mình sẽ", 2.1, 3.5], ["Hôm nay mình sẽ nấu phở bò.", 4.2, 6.4], ["ờ", 7.1, 7.5],
          ["Nước dùng phải trong và", 8.2, 9.8], ["nước dùng phải trong và ngọt.", 10.5, 12.5],
          ...["Xương ống được rửa thật sạch.", "Hành tím nướng cho thơm.", "Gừng đập dập thả vào nồi.", "Lửa để nhỏ suốt sáu tiếng.", "Bọt nổi lên thì vớt đi.", "Bánh phở trụng vừa chín tới.", "Thịt bò thái lát thật mỏng.", "Rau thơm ăn kèm cho ngon."].map((x, i) => [x, 13.2 + i * 2.5, 15 + i * 2.5] as [string, number, number])];
        const talking = join(media, "takes.mp4"), heard = lines.flatMap(([text, a, b]) => text.split(" ").map((w, i, all) => ({ text: w, start: +(a + ((b - a) * i) / all.length).toFixed(3), end: +(a + ((b - a) * (i + 1)) / all.length).toFixed(3) })));
        ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=34", "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*440*t)*(${lines.map(([, a, b]) => `between(t,${a},${b})`).join("+")})':s=48000:d=34`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", talking);
        const kept = transcriptFile(dir, talking);
        mkdirSync(dirname(kept), { recursive: true });
        writeFileSync(kept, JSON.stringify({ language: "vi", words: heard, ...asrIdentity() }));
        await open("takes", "takes.mp4", 60);
        await applyLatest(dir, [{ op: "update_clip", id: "takes", set: { duration: 34 } }]);
        await untilPage("takes whole", atRev(load().revision));
        const asset = clipIn(load(), "takes").asset, mine = (tl: any) => tl.tracks.find((x: any) => x.id === "overlay").clips.filter((c: any) => c.asset === asset);
        const showTakes = async () => { await clickClip("takes"); await click("#tab-transcript"); return untilPage("takes listed", `document.querySelectorAll("#takes .takegroup").length > 0`, 30_000); };
        const rows = `[].map.call(document.querySelectorAll("#takes .takegroup"), function (g) { return [].map.call(g.querySelectorAll(".take"), function (n) { return [n.querySelector("b").textContent, n.querySelector(".takesay span:last-child").textContent, n.querySelector(".row .mut").textContent]; }); })`;
        check("takes: each sentence said again is listed with what each take says, where it is and which stays", await showTakes() && JSON.stringify(await js(rows)) === JSON.stringify([
          [["1.1", "Hôm nay mình", t("txRestart")], ["1.2", "Hôm nay mình sẽ", t("txRestart")], ["1.3", "Hôm nay mình sẽ nấu phở bò.", t("txStays")]],
          [["2.1", "Nước dùng phải trong và", t("txRestart")], ["2.2", "nước dùng phải trong và ngọt.", t("txStays")]]]), await js(rows));
        const look = `[].map.call(document.querySelectorAll("#words .word.again"), function (w) { return [w.textContent, getComputedStyle(w).textDecorationStyle, w.getAttribute("aria-label"), w.getAttribute("data-take")]; })`;
        const spoiled = await js(look);
        check("  their words are marked apart from cut words by more than colour: a wavy line, a number on the first and a name that says which take", spoiled.length === 12 && spoiled.every((x: any[]) => x[1] === "wavy" && x[2].startsWith(x[0] + ", ")) && spoiled.map((x: any[]) => x[3]).filter(Boolean).join() === "1.1,1.2,2.1"
          && spoiled[0][2] === "Hôm, " + t("txTakeWord", "1.1"), spoiled);
        check("  a long transcript is all there", (await js(`document.querySelectorAll("#words .word").length`)) === heard.length, heard.length);
        for (const l of ["en", "vi"]) for (const w of [1440, 360]) {
          await js(`$("lang").querySelector('[data-value="${l}"]').click()`); await viewport(w);
          await showTakes();
          await js(`$("msg").textContent = ""; $("msg").className = ""`); // a message of an earlier row is not part of this picture
          check(`  the takes fit the screen (${l}, ${w} px)`, await js(`[].every.call(document.querySelectorAll("#takes .takesay, #takes .takekeep, #takes .mut, #words .word.again"), function (n) { var b = n.getBoundingClientRect(); return b.width > 0 && b.left >= 0 && b.right <= innerWidth + 1 && n.scrollWidth <= n.clientWidth + 1; })`));
          await js(`$("takes").scrollIntoView({ block: "start" })`);
          await shot(`takes-${l}-${w}`);
        }
        await js(`$("lang").querySelector('[data-value="en"]').click()`); await viewport(1440); await showTakes();
        const rev = load().revision, keepButton = (i: number) => `document.querySelectorAll("#takes .takekeep")[${i}]`;
        const ranges = (tl: any) => mine(tl).map((c: any) => [+(c.in ?? 0).toFixed(1), +((c.in ?? 0) + c.duration).toFixed(1)]);
        await tabTo(`e.matches("#takes .takekeep") && e === ${keepButton(2)}`, 200);
        await ENTER();
        check("  Keep, from the keyboard, cuts the other takes of that sentence at their pauses in one revision", await untilFile((tl) => tl.revision === rev + 1 && JSON.stringify(ranges(tl)) === "[[4.1,34]]"), ranges(load()));
        await untilPage("kept", atRev(load().revision));
        check("    the other sentence is still listed, and the words cut from the head are offered back", await untilPage("after keep", `document.querySelectorAll("#takes .takegroup").length === 1 && document.querySelectorAll("#words .word.cut").length === 7`), await js(`$("transcript").textContent.slice(0, 600)`));
        await js(`document.querySelector("#words .word.cut").focus()`);
        await ENTER();
        check("    and choosing the first of them gives the head back", await untilFile((tl) => tl.revision === rev + 2 && JSON.stringify(ranges(tl)) === "[[0,34]]"), ranges(load()));
        await untilPage("head back", atRev(load().revision));
        await showTakes();
        await js(`${keepButton(0)}.click()`);
        check("  an earlier take can be kept instead: the two others go", await untilFile((tl) => tl.revision === rev + 3 && JSON.stringify(ranges(tl)) === "[[0,2],[7,34]]"), ranges(load()));
        await untilPage("first kept", atRev(load().revision));
        await click("#undo");
        check("  and one undo brings both back", await untilFile((tl) => tl.revision === rev + 4 && JSON.stringify(ranges(tl)) === "[[0,34]]"), ranges(load()));
        await untilPage("takes undo seen", atRev(load().revision));

        // the same clip's rough cut: all three kinds in one list
        await clickClip("takes"); await click("#tab-transcript");
        await untilPage("takes back", `!!$("txrough")`);
        const all = await api.suggestCuts(dir, "takes"), kinds = all.cuts.map((x) => x.kind), r0 = load().revision;
        const kindBox = (k: string) => `document.querySelector('#rough .rckind[data-kind="${k}"] input')`;
        const ticked = `[].map.call(document.querySelectorAll("#rough .rccut"), function (n) { return n.querySelector("input").checked; })`;
        check("rough cut: fillers, long pauses and takes said again in one list, in time order", await suggest("takes") && ["filler", "silence", "take"].every((k) => kinds.includes(k as any))
          && JSON.stringify(await js(listed)) === JSON.stringify(all.cuts.map((x) => [x.kind, true])), [kinds, await js(listed), await js(`$("transcript").textContent`)]);
        // hearing one: what the file sounds like around it, and what would play across it once cut
        await js(`window.__played = []; window.__play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { window.__played.push(this.src); return Promise.resolve(); }`);
        const hearing = async (cls: string, i: number) => {
          await js(`window.__played = []; document.querySelectorAll("#rough .rccut")[${i}].querySelector(".${cls}").click()`);
          await untilPage("played", `window.__played.length === 1`);
          const u = new URL((await js(`window.__played[0]`)) as string), e = u.searchParams.getAll("e").map(Number);
          return u.searchParams.getAll("s").map((x, k) => [Number(x), e[k]!]);
        };
        const mid = kinds.indexOf("filler"), cut = all.cuts[mid]!; // the clip starts its own file at timeline 60
        const now = await hearing("rcnow", mid), after = await hearing("rcafter", mid), at = (x: number) => x - 60;
        const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
        check("  'as it is' plays the moment with the cut's stretch in it", now.length === 1 && near(now[0]![0]!, at(cut.start) - 1.5) && near(now[0]![1]!, at(cut.end) + 1.5), [now, cut]);
        check("  'with the cut' plays what would be heard: up to the cut, then on from after it", after.length === 2 && near(after[0]![0]!, at(cut.start) - 1.5) && near(after[0]![1]!, at(cut.start)) && near(after[1]![0]!, at(cut.end)) && near(after[1]![1]!, at(cut.end) + 1.5), [after, cut]);
        await js(`HTMLMediaElement.prototype.play = window.__play`);
        await js(`${kindBox("take")}.click()`);
        check("  one click leaves every take in, and only takes", JSON.stringify(await js(ticked)) === JSON.stringify(kinds.map((k) => k !== "take")) && (await js(`document.querySelector('#rough .rckind[data-kind="take"]').textContent`)).includes(t("rcKindCount", t("rcKind_take"), 0, 3)), await js(ticked));
        await tick(kinds.indexOf("take"));
        check("    and a kind with some ticked shows as neither all nor none", await js(`${kindBox("take")}.indeterminate || ${kindBox("take")}.getAttribute("aria-checked") === "mixed"`), await js(`${kindBox("take")}.outerHTML`));
        await tick(kinds.indexOf("take"));
        await click("#rcclose");
        check("  closing the list changes nothing and brings the words back", await untilPage("closed", `!$("rough") && !!$("words")`) && load().revision === r0);
        for (const l of ["en", "vi"]) for (const w of [1440, 360]) {
          await js(`$("lang").querySelector('[data-value="${l}"]').click()`); await viewport(w);
          await suggest("takes");
          await js(`$("msg").textContent = ""; $("msg").className = ""`);
          check(`  the list fits the screen (${l}, ${w} px)`, await js(`[].every.call(document.querySelectorAll("#rough *"), function (n) { var b = n.getBoundingClientRect(); return !b.width || b.left >= -1 && b.right <= innerWidth + 1; })`));
          await js(`$("rough").scrollIntoView({ block: "start" })`);
          await shot(`rough-${l}-${w}`);
          await click("#rcclose");
        }
        await js(`$("lang").querySelector('[data-value="en"]').click()`);
        // in a short window Apply is reachable without the list being scrolled to its end
        await viewport(1440, 600);
        await suggest("takes");
        const inView = `(function(){var b=$("rcapply"),r=b.getBoundingClientRect();return r.bottom<=innerHeight&&b.contains(document.elementFromPoint(r.left+r.width/2,r.bottom-3))})()`;
        await js(`$("rough").scrollIntoView({ block: "start" })`);
        check("  in a window 600 px high Apply is in view with a long list", await untilPage("apply in view", inView, 5_000), await js(`JSON.stringify([$("rcapply").getBoundingClientRect(), innerHeight])`));
        await click("#rcclose");
        await viewport(1440);
        // the project changes while the list is open: nothing is applied to what was not looked at
        await suggest("takes");
        await applyLatest(dir, [{ op: "add_marker", t: 1, label: "elsewhere" }]);
        const r1 = load().revision;
        check("  when the project changes, the list says so and Apply is off", await untilPage("notice", `!!$("rcstale") && $("rcapply").getAttribute("aria-disabled") === "true"`) && load().revision === r1, await js(`$("transcript").textContent`));
        await click("#rcagain");
        check("    looking again reads the new state", await untilPage("fresh", `!$("rcstale") && !!$("rcapply") && $("rcapply").getAttribute("aria-disabled") !== "true"`, 30_000));
        await click("#rcclose");
        // the keyboard alone: ask, leave one kind in, apply, one undo
        await clickClip("takes"); await click("#tab-transcript");
        await js(`window.__sent = []; window.__fetch = window.fetch; window.fetch = function (u, o) { if (u === "/api/ops") window.__sent.push(JSON.parse(o.body)); return window.__fetch(u, o); }; document.activeElement.blur()`);
        await tabTo(`e.id === "txrough"`, 300);
        await ENTER();
        await untilPage("list by keyboard", `!!$("rcapply")`, 30_000);
        check("  by keyboard: the list takes the focus when it opens", await untilPage("focus", `!!document.activeElement.closest("#rough")`), await js(`document.activeElement.outerHTML.slice(0, 120)`));
        await tabTo(`e === ${kindBox("silence")}`, 100);
        await SPACE();
        await tabTo(`e.id === "rcapply"`, 200);
        await ENTER();
        const wanted = all.cuts.filter((x) => x.kind !== "silence").map((x) => x.cut);
        check("  by keyboard: a kind left in and the rest applied as one revision, at the revision the list was read at", await untilFile((tl) => tl.revision === r1 + 1)
          && await untilPage("sent", `window.__sent.length === 1`) && JSON.stringify((await js(`window.__sent[0]`) as any).ops.map((o: any) => [o.op, o.cuts])) === JSON.stringify([["rough_cut", wanted]]) && (await js(`window.__sent[0].revision`)) === r1, [await js(`window.__sent`), wanted]);
        await js(`window.fetch = window.__fetch`);
        await untilPage("rough seen", atRev(load().revision));
        await click("#undo");
        check("  and one undo brings everything back", await untilFile((tl) => tl.revision === r1 + 2 && JSON.stringify(ranges(tl)) === "[[0,34]]"), ranges(load()));
        await untilPage("rough undone", atRev(load().revision));
        // one clip in two pieces, their in-points written as times and the later piece first in the track: what is heard follows the timeline
        await applyLatest(dir, [{ op: "add_track", kind: "video", id: "split" }, { op: "add_clip", track: "split", src: talking, id: "tailPiece", at: 67, in: "00:07", duration: 10 }, { op: "add_clip", track: "split", src: talking, id: "headPiece", at: 64, in: "4s", duration: 3 }]);
        await untilPage("pieces seen", atRev(load().revision));
        const split = await api.suggestCuts(dir, "headPiece"), over = split.cuts.findIndex((x) => x.kind === "filler");
        await suggest("headPiece");
        await js(`window.__played = []; window.__play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { window.__played.push(this.src); return Promise.resolve(); }`);
        const across = await hearing("rcnow", over), f = split.cuts[over]!;
        await js(`HTMLMediaElement.prototype.play = window.__play`);
        check("  listening across two pieces plays them in timeline order, from in-points written as times", f.start - 1.5 < 67 && f.end + 1.5 > 67 && across.length === 2
          && near(across[0]![0]!, 4 + f.start - 1.5 - 64) && near(across[0]![1]!, 7) && near(across[1]![0]!, 7) && near(across[1]![1]!, 7 + f.end + 1.5 - 67), [across, f]);
        await click("#rcclose");
      }
    } finally { process.env.PATH = env.PATH; if (env.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = env.model; }
    await click("#tab-media");
  }
  // The page over a history entry that cannot be read: the stream's error event reaches the message box (not a blank page), and once the entry is removed the page's own reconnect fills it in
  // and takes the no-state messages away. Before that state the page's writes, keys and zoom refuse by name instead of throwing.
  console.log("make shorts");
  {
    // Make shorts: from the Moments view, a video with no transcript is indexed with speech from the dialog; its stretches are read, played, chosen and made
    const shDir = join(tmp, "shorts-src"), talk = join(media, "talk.mp4"), shBin = join(tmp, "shorts-bin"), shModel = join(tmp, "shorts.bin");
    /** tone in [0.8+3.8i, 3.8+3.8i], silence between: four sentences */
    const tones = Array.from({ length: 4 }, (_, i) => "between(t," + (0.8 + i * 3.8).toFixed(2) + "," + (3.8 + i * 3.8).toFixed(2) + ")").join("+");
    ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=16", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*(" + tones + ")':s=48000:d=16", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac", talk);
    const said = ["Why do plants turn?", "Stems grow in shade.", "A hormone collects there.", "Farmers use this trick."].flatMap((s, i) => { const w = s.split(" "), d = 3 / w.length; return w.map((text, k) => ({ text: " " + text, offsets: { from: Math.round((0.8 + i * 3.8 + k * d) * 1000), to: Math.round((0.8 + i * 3.8 + (k + 1) * d) * 1000) } })); });
    writeFileSync(shModel, "");
    fakeBin(shBin, "whisper-cli", `${ARGS}if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify(JSON.stringify({ result: { language: "en" }, transcription: said }))});`);
    api.create(shDir, { preset: "youtube" });
    await applyLatest(shDir, [{ op: "add_clip", track: "main", src: talk }]);
    const was = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
    process.env.PATH = `${shBin}${delimiter}${was.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = shModel;
    const shUi = await startUi(shDir, { port: 0 });
    try {
      await viewport(1440);
      await page("Page.navigate", { url: shUi.url });
      await untilPage("shorts project", `!!$("tab-media")`);
      await click("#tab-media");
      await js(`$("mkind").querySelector('[data-value="moments"]').click()`);
      check("Make shorts: the Moments view offers it", await untilPage("moments of the shorts project", `!!$("mshorts")`), await js(`$("moments") ? $("moments").textContent.slice(0, 200) : "no moments view"`));
      await click("#mshorts");
      await untilPage("shorts dialog", `!!$("shfind") && $("shfind").offsetParent !== null`);
      await dialogShort("shorts");
      await js(`__set($("shmin"), "3"); __set($("shmax"), "10")`);
      await click("#shfind");
      check("Make shorts: a video that is not indexed says so, with a button that transcribes and indexes it", await untilPage("not indexed", `!!$("shindex") && $("sherror").textContent.indexOf("not_indexed") >= 0`), await js(`$("shorts").textContent.slice(0, 400)`));
      await click("#shindex");
      check("  after it the stretches are listed, each with its picture, text and reasons", await untilPage("candidates", `document.querySelectorAll("#shlist .short").length > 0 && [].every.call(document.querySelectorAll("#shlist .short"), function (n) { var i = n.querySelector("img.shthumb"); return i && i.naturalWidth > 0 && n.querySelector(".shwords").textContent.length > 0 && n.querySelector(".shreasons").textContent.indexOf("words per second") >= 0; })`, 60_000), await js(`$("shorts").textContent.slice(0, 600)`));
      check("  nothing is chosen, so Create is off", await js(`__off("shgo")`));
      await js(`document.querySelector("#shlist .short .shplay").click()`);
      check("  Play plays that stretch of the source in the dialog", await untilPage("playing", `(function(){ var v = document.querySelector("#shlist video.shvideo"); return !!v && v.readyState >= 2 && v.currentSrc.indexOf("#t=") > 0 && v.currentTime > 0; })()`), await js(`(document.querySelector("#shlist video") || {}).currentSrc`));
      await tabTo(`e.matches("#shlist .shpick input, #shlist .shpick")`);
      await SPACE();
      check("  the keyboard chooses a stretch", await untilPage("chosen", `!__off("shgo") && document.querySelectorAll("#shlist .short.on").length === 1`));
      const labelled = `[].every.call(document.querySelectorAll("#shorts input:not([type=hidden])"), function (i) { return (i.labels && i.labels.length > 0) || i.getAttribute("aria-label") || i.getAttribute("aria-labelledby"); })`;
      check("  every field of the dialog has a label", await js(labelled));
      await js(`__set(document.querySelector("#shlist .short.on .shtitle input"), "Cây xanh")`);
      for (const l of ["en", "vi"]) for (const w of [1440, 360]) {
        await viewport(w);
        await js(`document.querySelector('#lang [data-value="${l}"]').click()`);
        await untilPage("shorts " + l, `document.querySelector('#lang [data-value="${l}"]').getAttribute("aria-checked") === "true"`);
        check(`  ${l} at ${w} px: the dialog fits the window and nothing in it is wider than it`, await js(`(function(){ var d = document.querySelector("#shorts .shform"), r = d.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && d.scrollWidth <= d.clientWidth && [].every.call(d.querySelectorAll("button, input, video, img, code"), function (n) { var b = n.getBoundingClientRect(); return !b.width || (b.left >= r.left - 1 && b.right <= r.right + 1); }); })()`),
          await js(`(function(){ var d = document.querySelector("#shorts .shform"); return [d.scrollWidth, d.clientWidth, d.getBoundingClientRect().right, innerWidth]; })()`));
        check("    its reasons are in that language", await js(`document.querySelector("#shlist .shreasons").textContent`).then((x) => x.includes(l === "vi" ? "từ mỗi giây" : "words per second")));
        await shot(`shorts-${l}-${w}`);
      }
      await viewport(1440); await lang("en");
      await js(`$("shorts").querySelector(".shform").scrollTop = 0`);
      await click("#shgo");
      check("  Create makes it as a task and lists the short, its times, the folder and the command that opens it", await untilPage("made", `!!document.querySelector('#tasklist .task[data-kind="shorts"][data-status="done"]') && document.querySelectorAll("#shmade .shresult").length === 1 && $("shcommand").textContent.indexOf("agentcut ui ") === 0`, 60_000), await js(`$("shorts").textContent.slice(-600)`));
      check("    the results are scrolled into view", await untilPage("results shown", `$("shmade").getBoundingClientRect().top < $("shorts").querySelector(".shform").getBoundingClientRect().bottom - 40`));
      const [made] = readdirSync(join(shDir, "renders")).filter((f) => f.startsWith("shorts-"));
      check("    in a new folder of renders/, under the title typed", !!made && existsSync(join(shDir, "renders", made, "Cây xanh", "project.json")), readdirSync(join(shDir, "renders")));
      await js(`window.__opened = []; window.open = function () { var tab = { location: {}, close: function () {} }; window.__opened.push(tab); return tab; }`);
      await js(`document.querySelector("#shmade .shopen").click()`);
      check("    Open takes a new tab to that short's editor", await untilPage("opened", `window.__opened.length === 1 && /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/$/.test(window.__opened[0].location.href)`), await js(`JSON.stringify(window.__opened)`));
      await js(`document.querySelectorAll("#shlist .shpick input")[0].click(); document.querySelectorAll("#shlist .shpick input")[1].click()`);
      await untilPage("second chosen", `document.querySelectorAll("#shlist .short.on").length === 1 && document.querySelectorAll("#shlist .short")[1].classList.contains("on")`);
      const offered = await js(`document.querySelectorAll("#shlist .shtitle input")[1].placeholder`);
      await click("#shgo");
      await untilPage("made again", `!!document.querySelector("#shmade .shresult b") && document.querySelector("#shmade .shresult b").textContent !== "Cây xanh"`, 60_000);
      check("    a title left empty is the one the field offers", offered.length > 0 && await js(`document.querySelector("#shmade .shresult b").textContent`) === offered, [offered, await js(`$("shmade").textContent.slice(0, 200)`)]);
      await shot("shorts-made");
      await viewport(360); await js(`$("shmade").scrollIntoView({ block: "end" })`); await shot("shorts-made-360");
      await viewport(1440);
      // every sentence the server sends reaches a Vietnamese page in Vietnamese: an own start and end in mid-sentence, far from any pause, carry warnings
      await lang("vi");
      await js(`var row = document.querySelector("#shlist .short.on"); __set(row.querySelector(".shstart"), "2.3"); __set(row.querySelector(".shend"), "13.7"); __set(row.querySelector(".shtitle input"), "Giữa câu")`);
      await click("#shgo");
      await untilPage("made with warnings", `!!document.querySelector("#shmade .shresult b") && document.querySelector("#shmade .shresult b").textContent === "Giữa câu"`, 60_000);
      const result = await js(`document.querySelector("#shmade .shresult").textContent`);
      check("  a made short says its warnings, framing and captions in Vietnamese", result.includes("điểm đầu không nằm trong khoảng lặng đo được và không có khoảng nào") && result.includes("điểm cuối không nằm trong khoảng lặng đo được và không có khoảng nào")
        && /chưa cài uv|chưa tải model khuôn mặt/.test(result) && !/measured pause|which runs|face model|captions/.test(result), result);
      for (const w of [1440, 360]) { await viewport(w); await js(`$("shmade").scrollIntoView({ block: "end" })`); await shot(`shorts-warnings-vi-${w}`); }
      await viewport(1440);
      const suggestWith = async (min: string, max: string) => { await js(`__set($("shmin"), "${min}"); __set($("shmax"), "${max}")`); await click("#shfind"); };
      await suggestWith("500", "600");
      check("  a suggestion's warning is in Vietnamese", await untilPage("no run", `[].some.call(document.querySelectorAll("#shorts .shwarn"), function (n) { return n.textContent.indexOf("không có chuỗi câu trọn vẹn nào dài 500-600 giây") === 0; })`), await js(`$("shorts").textContent.slice(0, 600)`));
      await suggestWith("10", "3");
      check("  and so is a refusal", await untilPage("bad lengths", `!!$("sherror") && $("sherror").textContent.indexOf("[bad_value] độ dài tính bằng giây") >= 0 && $("sherror").textContent.indexOf("lengths must be") < 0`), await js(`$("sherror") && $("sherror").textContent`));
      await lang("en");
    } finally {
      process.env.PATH = was.PATH;
      if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model;
      await page("Page.navigate", { url: ui.url }); // the checks after these use the suite's own page
      await untilPage("the suite's page again", `!!$("tab-media") && $("rev").textContent.indexOf("rev ") === 0`);
      shUi.server.closeAllConnections?.();
      await new Promise((ok) => shUi.server.close(ok));
    }
  }
  console.log("pick passages");
  {
    // Pick passages: from the Moments view, a recording with no transcript is indexed from the dialog; its sentences are read, searched, heard, picked,
    // ordered and added to this timeline as one undo step. Sentence i is a tone in [0.8+3.8i, 3.8+3.8i] with silence between.
    const psDir = join(tmp, "passages-src"), talk = join(media, "speech.mp4"), psBin = join(tmp, "passages-bin"), psModel = join(tmp, "passages.bin");
    const EN = ["Why do plants turn?", "Stems grow in shade.", "A hormone collects there.", "Cells stretch and grow.", "Farmers use this trick.", "Seven days bend it."];
    const tones = EN.map((_, i) => "between(t," + (0.8 + i * 3.8).toFixed(2) + "," + (3.8 + i * 3.8).toFixed(2) + ")").join("+");
    ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=23.6", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*(" + tones + ")':s=48000:d=23.6", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac", talk);
    const heard = EN.flatMap((s, i) => { const w = s.split(" "), d = 3 / w.length; return w.map((text, k) => ({ text: " " + text, offsets: { from: Math.round((0.8 + i * 3.8 + k * d) * 1000), to: Math.round((0.8 + i * 3.8 + (k + 1) * d) * 1000) } })); });
    writeFileSync(psModel, "");
    fakeBin(psBin, "whisper-cli", `${ARGS}if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify(JSON.stringify({ result: { language: "en" }, transcription: heard }))});`);
    api.create(psDir, { preset: "youtube" });
    await applyLatest(psDir, [{ op: "import_media", path: talk, id: "speech" }]);
    const was = { PATH: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
    process.env.PATH = `${psBin}${delimiter}${was.PATH}`; process.env.AGENTCUT_WHISPER_MODEL = psModel;
    const psUi = await startUi(psDir, { port: 0 });
    const onDisk = () => JSON.parse(readFileSync(join(psDir, "project.json"), "utf8"));
    const main = () => onDisk().tracks.find((x: any) => x.id === "main").clips as any[];
    const rows = `document.querySelectorAll("#psglist .psgrow")`;
    const picks = `[].map.call(document.querySelectorAll("#psgpicks .psgpick"), function (n) { return n.dataset.first + "-" + n.dataset.last; }).join()`;
    const row = (n: number, cls: string) => `#psglist [data-n="${n}"] .${cls}`;
    const search = async (q: string) => { await js(`__set($("psgquery").tagName === "INPUT" ? $("psgquery") : $("psgquery").querySelector("input"), ${JSON.stringify(q)})`); await click("#psgquery-go"); };
    try {
      await viewport(1440);
      await page("Page.navigate", { url: psUi.url });
      await untilPage("passages project", `!!$("tab-media")`);
      await click("#tab-media");
      await js(`$("mkind").querySelector('[data-value="moments"]').click()`);
      check("Pick passages: the Moments view offers it", await untilPage("moments", `!!$("mpassages")`));
      await click("#mpassages");
      check("  a recording with no transcript says so, with a button that transcribes and indexes it", await untilPage("not indexed", `!!$("psgindex") && $("psgerror").textContent.indexOf("not_indexed") >= 0`), await js(`$("passages").textContent.slice(0, 400)`));
      await dialogShort("passages");
      const before = readFileSync(join(psDir, "project.json"), "utf8");
      await click("#psgindex");
      await untilPage("indexed", `${rows}.length > 0`, 60_000);
      // the engine hears the speech spans joined, which a fixed fake cannot time: the words are saved here at the tones' own times
      const file = transcriptFile(psDir, talk), indexed = JSON.parse(readFileSync(file, "utf8"));
      const saved = { ...indexed, words: heard.map((w) => ({ text: w.text.trim(), start: w.offsets.from / 1000, end: w.offsets.to / 1000 })) };
      writeFileSync(file, JSON.stringify(saved));
      await search("");
      // the re-read drops the warnings the engine's times had, so the centred dialog shrinks: nothing is pressed before it is drawn
      await untilPage("the saved words read", `${rows}.length === 6 && !document.querySelector("#psglist .shwarn") && document.querySelector("#psglist .mono").textContent.indexOf("0:00.5") >= 0 && /0:19\.5/.test($("psglist").textContent)`);
      check("  after it the sentences are listed with their numbers, times and words", await untilPage("sentences", `${rows}.length === 6`, 60_000)
        && await js(`[].map.call(${rows}, function (n) { return n.querySelector("[id^=psgtext]").textContent; }).join("|")`) === EN.join("|") && await js(`$("psgsum").textContent`) === t("psgSummary", 0, "0.0"), await js(`$("passages").textContent.slice(0, 600)`));
      check("  nothing is picked and Add to timeline is off", await js(`__off("psgaddall") && document.querySelectorAll("#psgpicks .psgpick").length === 0`));
      await click("#psgsuggest");
      check("  suggestions are marks only: none is picked", await untilPage("marks", `document.querySelectorAll("#psglist .psgmark").length > 0`) && await js(picks) === "", await js(`$("passages").textContent.slice(0, 400)`));
      await search("GROW");
      check("search keeps the sentences that say it", await untilPage("found", `${rows}.length === 2 && $("psgcount").textContent.indexOf("2 of 6") === 0`), await js(`$("psgcount").textContent`));
      await search("zebra");
      check("  nothing found says so", await untilPage("none", `!!$("psgnone") && ${rows}.length === 0`));
      await search("");
      await untilPage("all again", `${rows}.length === 6`);
      await js(`window.__heard = []; var p0 = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { window.__heard.push(this.src); return p0.apply(this, arguments); }`);
      await click(row(2, "psghear"));
      check("Play hears that sentence's own stretch of the source, and the button stops it", await untilPage("heard", `window.__heard.length === 1 && window.__heard[0].indexOf("/api/listen/speech?s=") > 0 && document.querySelector(${JSON.stringify(row(2, "psghear"))}).textContent === ${JSON.stringify(t("stop"))}`), await js(`window.__heard`));
      await click(row(2, "psghear"));
      // by keyboard: the fourth sentence, then the first, then the second joined to it
      await js(`document.querySelector(${JSON.stringify(row(3, "psgadd"))}).focus()`);
      check("Tab moves from one sentence's buttons to the next one's", await tabTo(`e.matches(${JSON.stringify(row(4, "psgadd"))})`, 4));
      await SPACE();
      await untilPage("first pick", `${picks} === "4-4"`);
      check("  the keyboard picks a sentence; focus stays on its button, which now says where it is", await js(`document.activeElement.matches(${JSON.stringify(row(4, "psgadd"))}) && document.activeElement.textContent`) === t("psgIn", 1), await js(`document.activeElement.outerHTML.slice(0, 200)`));
      await click(row(1, "psgadd"));
      await untilPage("second pick", `${picks} === "4-4,1-1"`);
      check("  the sentence after a pick is offered to it", await js(`document.querySelector(${JSON.stringify(row(2, "psgadd"))}).textContent`) === t("psgJoin", 2));
      await click(row(2, "psgadd"));
      await untilPage("run", `${picks} === "4-4,1-2"`);
      await click(row(6, "psgadd"));
      await untilPage("third pick", `${picks} === "4-4,1-2,6-6"`);
      const field = (i: number, k: number) => `document.querySelectorAll("#psgpicks .psgpick")[${i}].querySelectorAll("input")[${k}]`;
      await js(`__set(${field(1, 0)}, "Câu hỏi mở"); __set(${field(1, 1)}, "nêu vấn đề")`);
      await js(`document.querySelectorAll("#psgpicks .psgup")[1].focus()`);
      await ENTER();
      check("Move up reorders by keyboard, keeps the title with its pick and leaves focus on that pick", await untilPage("moved", `${picks} === "1-2,4-4,6-6"`)
        && await js(`${field(0, 0)}.value`) === "Câu hỏi mở" && await untilPage("focus", `!!document.activeElement.closest(".psgpick") && document.activeElement.closest(".psgpick").dataset.first === "1"`), await js(`[document.activeElement.id, ${picks}]`));
      await click("#psgpicks .psgpick:nth-child(1) .psgless");
      await untilPage("shorter", `${picks} === "1-1,4-4,6-6"`);
      await click(row(2, "psgadd"));
      await untilPage("joined again", `${picks} === "1-2,4-4,6-6"`);
      await click("#psgpicks .psgpick:nth-child(3) .psgremove");
      await untilPage("removed", `${picks} === "1-2,4-4"`);
      await click(row(6, "psgadd"));
      await untilPage("added back", `${picks} === "1-2,4-4,6-6"`);
      const sum = await js(`$("psgsum").textContent`) as string;
      check("the foot says how many picks and how long they are", sum.startsWith("Picks: 3, ") && Math.abs(Number(sum.split(", ")[1].split(" ")[0]) - 13) < 2, sum);
      check("  every field has a label, and nothing has been saved", await js(`[].every.call(document.querySelectorAll("#passages input:not([type=hidden])"), function (i) { return (i.labels && i.labels.length > 0) || i.getAttribute("aria-label") || i.getAttribute("aria-labelledby"); })`)
        && readFileSync(join(psDir, "project.json"), "utf8") === before);
      for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 800], [1440, 600]]) {
        await viewport(w, h);
        await js(`document.querySelector('#lang [data-value="${l}"]').click()`);
        await untilPage("passages " + l, `$("psgaddall").textContent === ${JSON.stringify(l === "vi" ? "Thêm vào timeline" : "Add to timeline")}`);
        await js(`$("passages").querySelector(".shform").scrollTop = 0`);
        check(`  ${l} at ${w}x${h}: nothing is wider than the dialog, and the count and Add to timeline are in view`, await js(`(function(){ var d = document.querySelector("#passages .shform"), r = d.getBoundingClientRect(), a = $("psgaddall").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && d.scrollWidth <= d.clientWidth && a.bottom <= Math.min(r.bottom, innerHeight) + 1 && a.top >= r.top && [].every.call(d.querySelectorAll("button, input, p, li, fieldset"), function (n) { var b = n.getBoundingClientRect(); return !b.width || (b.left >= r.left - 1 && b.right <= r.right + 1); }); })()`),
          await js(`(function(){ var d = document.querySelector("#passages .shform"), a = $("psgaddall").getBoundingClientRect(); return [d.scrollWidth, d.clientWidth, a.top, a.bottom, innerHeight]; })()`));
        await shot(`passages-${l}-${w}x${h}`);
        if (w === 360) { await click("#psgreview"); await shot(`passages-${l}-360-picks`); }
      }
      await viewport(1440, 600); await lang("en");
      const covered = () => js(`[].filter.call(document.querySelectorAll("#psglist button, #psgpicks button, #psgpicks input"), function (n) { n.scrollIntoView({ block: "nearest" }); var r = n.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !(e && (e === n || n.contains(e) || e.contains(n))); }).map(function (n) { return n.textContent || n.type; })`);
      check("  in a 600 px window, no control scrolled to lies under the foot", (await covered() as string[]).length === 0, await covered());
      await viewport(1440);
      await applyLatest(psDir, [{ op: "add_marker", t: 1 }]);
      check("an edit made meanwhile: the dialog says so and adding waits", await untilPage("moved project", `!!$("psgagain") && __off("psgaddall")`), await js(`$("passages").textContent.slice(0, 400)`));
      await click("#psgreread");
      check("  reading again keeps the picks and lets them be added", await untilPage("read again", `!!$("psgaddall") && !$("psgagain") && !__off("psgaddall")`) && await js(picks) === "1-2,4-4,6-6", await js(picks));
      const rev = onDisk().revision;
      // the add's answer is held after the server has applied it, so the page hears of the new revision first
      await js(`window.__release = null; var f = window.fetch; window.fetch = function (u) { var p = f.apply(this, arguments); if (String(u).indexOf("/api/ops") < 0) return p; window.fetch = f; return new Promise(function (ok, no) { window.__release = function () { p.then(ok, no); }; }); }`);
      await click("#psgaddall");
      await untilPage("the page at the new revision", `!!window.__release && ${atRev(rev + 1)}`);
      await click(row(3, "psgadd"));
      await click("#psgpicks .psgremove");
      await click("#psgquery-go");
      check("while the add is pending no pick can be added or removed, and our own change is not reported as someone else's", await js(picks) === "1-2,4-4,6-6" && await js(`!$("psgagain") && ${rows}.length === 6 && !document.querySelector("#psgquery-go").matches(":focus")`), await js(`[${picks}, $("passages").textContent.slice(0, 300)]`));
      await js(`window.__release()`);
      check("Add to timeline places the picks in their order", await untilPage("added", `!!$("psgdone")`) && main().length === 3 && main()[0].in < main()[1].in && main()[1].in < main()[2].in && onDisk().revision === rev + 1, main());
      check("  with the title and reason on the clip, the list emptied and no warning", main()[0].name === "Câu hỏi mở" && main()[0].note === "nêu vấn đề" && await js(picks) === "" && await js(`!document.querySelector("#psgdone .shwarn") && !$("psgagain")`), main()[0]);
      await shot("passages-done");
      await js(`$("passages").querySelector('button[aria-label="Close"], [data-testid*="close" i]')?.click()`);
      await press("Escape", "Escape", 27);
      await untilPage("closed", `!$("passages").open`);
      const first = main()[0].id;
      await untilPage("clip on the timeline", `!!${node(first)}`);
      await clickClip(first);
      check("  the inspector shows the clip's title and reason", await untilPage("note", `!!$("selnote") && $("selnote").textContent.indexOf("Câu hỏi mở") >= 0 && $("selnote").textContent.indexOf("nêu vấn đề") >= 0`), await js(`$("side").textContent.slice(0, 300)`));
      await shot("passages-inspector");
      await undoLatest(psDir);
      check("  one undo takes all of them off", main().length === 0, main());
      await untilPage("the page at the undone revision", atRev(onDisk().revision));
      // the dialog shows the rows it had while it reads again: a pick made then must not keep the revision of before the undo
      await js(`window.__release = null; var f = window.fetch; window.fetch = function (u) { var p = f.apply(this, arguments); if (String(u).indexOf("/api/speech") < 0) return p; window.fetch = f; return new Promise(function (ok, no) { window.__release = function () { p.then(ok, no); }; }); }`);
      await click("#mpassages");
      await untilPage("open again", `!!window.__release && ${rows}.length === 6 && !!document.querySelector("#passages[open]")`);
      await click(row(3, "psgadd"));
      await untilPage("one pick", `${picks} === "3-3"`);
      await js(`window.__release()`);
      check("opened again after the undo, a pick made while it reads again can be added with no second read", await untilPage("fresh", `!$("psgagain") && !__off("psgaddall")`) && await js(picks) === "3-3", await js(`$("passages").textContent.slice(0, 300)`));
      writeFileSync(file, JSON.stringify({ ...saved, words: saved.words.map((w: any) => ({ ...w, start: w.start + 0.01 })) }));
      await click("#psgaddall");
      check("words changed meanwhile: nothing is added and the dialog says so", await untilPage("stale", `!!$("psgagain") && $("psgagain").textContent.indexOf(${JSON.stringify(t("psgStale"))}) >= 0`) && main().length === 0, await js(`$("passages").textContent.slice(0, 400)`));
      await click("#psgreread");
      check("  reading again drops the picks made from the old words, and says so", await untilPage("dropped", `!!$("psglost") && ${picks} === "" && !$("psgagain")`), await js(picks));
      writeFileSync(file, JSON.stringify({ ...saved, words: [] }));
      await search("");
      check("a recording where no words were heard says so", await untilPage("no words", `!!$("psgerror") && $("psgerror").textContent.indexOf("no_speech") >= 0`), await js(`$("passages").textContent.slice(0, 400)`));
      await press("Escape", "Escape", 27);
      {
        // While the dialog is open, what it shows belongs to the recording it names: another is added, the named one removed, pointed elsewhere, all gone
        writeFileSync(file, JSON.stringify(saved));
        const clipOf = (name: string, hz: number) => { const out = join(media, name); ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=12:duration=23.6", "-f", "lavfi", "-i", `sine=frequency=${hz}:duration=23.6`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac", out); return out; };
        const other = clipOf("passages-other.mp4", 500), third = clipOf("passages-new.mp4", 700);
        await applyLatest(psDir, [{ op: "import_media", path: other, id: "other" }]);
        await api.moments.index(psDir, { words: true, assets: ["other"] });
        writeFileSync(transcriptFile(psDir, other), JSON.stringify({ ...JSON.parse(readFileSync(transcriptFile(psDir, other), "utf8")), words: saved.words.map((w: any) => ({ ...w, text: w.text.toUpperCase() })) }));
        const SPEECH = EN.join("|"), OTHER = SPEECH.toUpperCase();
        const said = `[].map.call(${rows}, function (n) { return n.querySelector("[id^=psgtext]").textContent; }).join("|")`;
        const shows = (text: string) => untilPage("rows of the named recording", `${said} === ${JSON.stringify(text)}`);
        const state = () => js(`[$("psgasset") && $("psgasset").textContent, ${picks}, $("passages").textContent.slice(0, 300)]`);
        const edit = async (ops: object[]) => { await applyLatest(psDir, ops); await untilPage("the page at the new revision", atRev(onDisk().revision)); };
        const undo = async () => { await undoLatest(psDir); await untilPage("the page at the undone revision", atRev(onDisk().revision)); };
        /** the answer of the next request to this path is held until window.__release() */
        const holdAnswer = (path: string) => js(`(function () { window.__release = null; var f = window.fetch; window.fetch = function (u) { var p = f.apply(this, arguments); if (String(u).indexOf("${path}") < 0) return p; window.fetch = f; return new Promise(function (ok, no) { window.__release = function () { p.then(ok, no); }; }); }; })()`);
        await untilPage("the page at the new revision", atRev(onDisk().revision));
        await click("#mpassages");
        await untilPage("speech again", `${said} === ${JSON.stringify(SPEECH)}`);
        await click(row(3, "psgadd"));
        await untilPage("one pick", `${picks} === "3-3"`);
        await holdAnswer("/api/shorts/suggest");
        await click("#psgsuggest");
        await untilPage("suggest asked", `!!window.__release`);
        await pick(`$("psgasset")`, "passages-other.mp4");
        await shows(OTHER);
        await js(`window.__release()`);
        await untilPage("suggest answered", `$("psgsuggest").getAttribute("aria-busy") !== "true"`);
        check("suggestions that answer after another recording was chosen mark nothing in it", await js(`document.querySelectorAll("#psglist .psgmark").length`) === 0, await state());
        await pick(`$("psgasset")`, "speech.mp4");
        await shows(SPEECH);
        await edit([{ op: "remove_asset", id: "speech" }]);
        check("the named recording removed: the one now named is read, without the other's picks", await shows(OTHER) && await js(picks) === "", await state());
        await undo();
        await edit([{ op: "remove_asset", id: "other" }]);
        check("  and back: its sentences and its pick are there again", await shows(SPEECH) && await js(picks) === "3-3", await state());
        await undo();
        await edit([{ op: "relink_asset", id: "speech", path: third }]);
        check("the named recording pointed at another file: that file is read, not the old one's sentences shown", await untilPage("relinked", `${rows}.length === 0 && !!$("psgindex") && $("psgerror").textContent.indexOf("not_indexed") >= 0`), await state());
        await js(`(function () { window.__speech = 0; var f = window.fetch; window.fetch = function (u) { if (String(u).indexOf("/api/speech") >= 0) window.__speech++; return f.apply(this, arguments); }; })()`);
        await edit([{ op: "add_marker", t: 2 }]);
        check("  after that refusal an unrelated edit reads nothing again", await js(`window.__speech`) === 0 && await js(`!!$("psgindex")`), await js(`window.__speech`));
        await undo();
        await undo();
        check("  undone, its sentences and pick are back", await shows(SPEECH) && await js(picks) === "3-3", await state());
        await edit([{ op: "remove_asset", id: "speech" }, { op: "remove_asset", id: "other" }]);
        check("every recording removed: it says to import one and shows no sentences", await untilPage("none left", `!!$("psgnomedia") && ${rows}.length === 0 && !$("psgsum")`), await state());
        await undo();
        check("  undone, they are read again with the pick", await shows(SPEECH) && await js(picks) === "3-3", await state());
        await pick(`$("psgasset")`, "passages-other.mp4");
        await shows(OTHER);
        await click(row(2, "psgadd"));
        await untilPage("other's pick", `${picks} === "2-2"`);
        await pick(`$("psgasset")`, "speech.mp4");
        await shows(SPEECH);
        await edit([{ op: "add_marker", t: 3 }]);
        await untilPage("moved", `!!$("psgreread")`);
        await click("#psgreread");
        await untilPage("addable", `!$("psgagain") && !__off("psgaddall")`);
        await holdAnswer("/api/ops");
        const rev = onDisk().revision;
        await click("#psgaddall");
        await untilPage("add applied", `!!window.__release && ${atRev(rev + 1)}`);
        await edit([{ op: "remove_asset", id: "speech", force: true }]);
        await js(`window.__release()`);
        check("the recording removed while its add is pending: the other one is read and keeps its own pick", await shows(OTHER) && await untilPage("its pick", `${picks} === "2-2"`), await state());
        await press("Escape", "Escape", 27);
      }
      const bare = join(tmp, "passages-none");
      api.create(bare, { preset: "youtube" });
      const bareUi = await startUi(bare, { port: 0 });
      try {
        await page("Page.navigate", { url: bareUi.url });
        await untilPage("empty project", `!!$("tab-media")`);
        await click("#tab-media");
        await js(`$("mkind").querySelector('[data-value="moments"]').click()`);
        await untilPage("moments", `!!$("mpassages")`);
        await click("#mpassages");
        check("a project with no recording says to import one", await untilPage("no media", `!!$("psgnomedia") && $("psgnomedia").textContent === ${JSON.stringify(t("psgNoMedia"))}`), await js(`$("passages").textContent.slice(0, 300)`));
        await applyLatest(bare, [{ op: "import_media", path: talk, id: "speech" }]);
        check("  one imported while the dialog is open is read", await untilPage("imported", `!$("psgnomedia") && !!$("psgindex") && $("psgerror").textContent.indexOf("not_indexed") >= 0`), await js(`$("passages").textContent.slice(0, 300)`));
        await press("Escape", "Escape", 27);
      } finally { bareUi.server.closeAllConnections?.(); await new Promise((ok) => bareUi.server.close(ok)); }
      const late = join(tmp, "passages-late");
      api.create(late, { preset: "youtube" });
      await applyLatest(late, [{ op: "import_media", path: talk, id: "speech" }]);
      const lateUi = await startUi(late, { port: 0 });
      try {
        const held = await page("Page.addScriptToEvaluateOnNewDocument", { source: `window.__heldStates = []` });
        await page("Page.navigate", { url: lateUi.url });
        await untilPage("late project", `!!$("tab-media") && !!window.__heldStates && window.__heldStates.length > 0`);
        await page("Page.removeScriptToEvaluateOnNewDocument", { identifier: held.identifier });
        await click("#tab-media");
        await js(`$("mkind").querySelector('[data-value="moments"]').click()`);
        await untilPage("moments", `!!$("mpassages")`);
        await click("#mpassages");
        await untilPage("open before the state", `!!document.querySelector("#passages[open]")`);
        await js(`(function () { var l = window.__heldStates; window.__heldStates = null; l.forEach(function (f) { f(); }); })()`);
        check("opened before the project's state has arrived, it reads once the state is there", await untilPage("read late", `!!$("psgindex") && $("psgerror").textContent.indexOf("not_indexed") >= 0`), await js(`$("passages").textContent.slice(0, 300)`));
        await press("Escape", "Escape", 27);
      } finally { lateUi.server.closeAllConnections?.(); await new Promise((ok) => lateUi.server.close(ok)); }
    } finally {
      process.env.PATH = was.PATH;
      if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model;
      await page("Page.navigate", { url: ui.url });
      await untilPage("the suite's page again", `!!$("tab-media") && $("rev").textContent.indexOf("rev ") === 0`);
      psUi.server.closeAllConnections?.();
      await new Promise((ok) => psUi.server.close(ok));
    }
  }
  console.log("page, unreadable history entry");
  {
    const badDir = join(tmp, "unreadable-entry");
    api.create(badDir, { preset: "square" });
    await applyLatest(badDir, [{ op: "add_marker", t: 1 }]);
    await applyLatest(badDir, [{ op: "add_marker", t: 2 }]);
    const stack = join(badDir, ".agentcut", "history", "undo"), entryName = readdirSync(stack).sort().pop()!, entry = join(stack, entryName);
    const noRev = JSON.parse(readFileSync(entry, "utf8")); delete noRev.revision;
    writeFileSync(entry, JSON.stringify(noRev));
    const bad = await startUi(badDir, { port: 0 });
    // two tabs on the same stateless project: the first only watches, the second is handled (clicks, keys) before its state arrives
    const openTab = async () => {
      const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
      const sid = (await cdp("Target.attachToTarget", { targetId, flatten: true })).sessionId;
      const on = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)).result?.value;
      const onUntil = async (expr: string, ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await on(expr).catch(() => false)) return true; await sleep(80); } return false; };
      await cdp("Runtime.enable", {}, sid);
      await cdp("Page.enable", {}, sid);
      await cdp("Page.navigate", { url: bad.url }, sid);
      return { targetId, on, onUntil };
    };
    const stateless = `document.getElementById("msg").className === "err" && document.getElementById("msg").textContent.indexOf("[bad_json]") >= 0 && document.getElementById("msg").textContent.indexOf(${JSON.stringify(entryName)}) >= 0 && document.getElementById("rev").textContent === ""`;
    const filled = `document.getElementById("rev").textContent.indexOf("rev ") === 0`;
    const tabs: { targetId: string }[] = [];
    try {
      const watch = await openTab(); tabs.push(watch);
      const hands = await openTab(); tabs.push(hands);
      check("over an unreadable history entry the page shows the named error and has no state", await watch.onUntil(stateless, 8000), await watch.on(`document.getElementById("msg").textContent`));
      // before any state the page has nothing to write against: each writer says so by name (a click that threw showed nothing), and the keys and the zoom do nothing
      await hands.onUntil(stateless, 8000);
      const errsBefore = consoleErrors.length;
      const refused = async (expr: string) => {
        for (let i = 0; i < 25; i++) { // the stream's own error comes back every few seconds: ask again until the refusal is what the box shows
          await hands.on(`document.getElementById("msg").className = ""; document.getElementById("msg").textContent = ""; ${expr}`);
          await sleep(100);
          if (await hands.on(`document.getElementById("msg").className === "err" && document.getElementById("msg").textContent.indexOf("[no_state]") === 0`)) return true;
        }
        return false;
      };
      const writers = {
        "Undo click": `document.getElementById("undo").click()`,
        "Redo click": `document.getElementById("redo").click()`,
        "Ctrl+Z": `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }))`,
        "Apply ops": `document.getElementById("ops").value = "[]"; document.getElementById("applyo").click()`,
      };
      const said: Record<string, boolean> = {};
      for (const [what, expr] of Object.entries(writers)) said[what] = await refused(expr);
      await hands.on(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }))`);
      await hands.on(`(function(){var z=document.getElementById("zoom"); z.value="200"; z.dispatchEvent(new Event("input"));})()`);
      await hands.on(`document.getElementById("scroll").dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true }))`);
      await sleep(300);
      check("with no state, Undo, Redo, Ctrl+Z and Apply ops each show the no-state refusal", Object.values(said).every(Boolean), said);
      check("  and those four, the arrow key, the zoom slider and the Ctrl+wheel throw no page exception", consoleErrors.length === errsBefore, consoleErrors.slice(errsBefore));
      // the second tab keeps asking for its refusal while it has no state (a click only then: once the state is there Undo would really undo), so the box holds the refusal when the state arrives.
      // The first ask is made while the entry is still there, so `before` is seeded from a page that surely has no state.
      let before = await hands.on(`(async function () { if (!document.getElementById("rev").textContent) document.getElementById("undo").click(); await null; await null; return document.getElementById("msg").textContent; })()`) as string;
      rmSync(entry);
      let after = { msg: "", cls: "", rev: "" };
      for (let t0 = Date.now(); !after.rev && Date.now() - t0 < 12000; await sleep(40)) {
        await hands.on(`if (!document.getElementById("rev").textContent) document.getElementById("undo").click()`);
        after = await hands.on(`({ msg: document.getElementById("msg").textContent, cls: document.getElementById("msg").className, rev: document.getElementById("rev").textContent })`);
        // a state that has arrived clears the box before React draws its revision: an empty box with no revision yet is that moment, not a missing refusal
        if (!after.rev && after.msg) before = after.msg;
      }
      check("  and after the entry is removed the page's reconnect fills it in", await watch.onUntil(filled, 12000), await watch.on(`document.getElementById("rev").textContent`));
      check("  the stream's error is gone from the box once the state is there", await watch.onUntil(`document.getElementById("msg").textContent === "" && document.getElementById("msg").className === ""`, 3000), await watch.on(`document.getElementById("msg").textContent`));
      check("  and so is the no-state refusal of the tab that had asked for it", before.indexOf("[no_state]") === 0 && !!after.rev && after.msg === "" && after.cls === "", { before, after });
      // a message the user caused is not the page's lack of state: a state event that follows does not take it away
      await watch.on(`document.getElementById("ops").value = "not json"; document.getElementById("applyo").click()`);
      await applyLatest(badDir, [{ op: "add_marker", t: 3 }]);
      const revNow = (await api.info(badDir)).revision;
      check("  while an error the user caused stays when a later state arrives", await watch.onUntil(`document.getElementById("rev").textContent.indexOf("rev ${revNow} ") === 0 && document.getElementById("msg").className === "err" && document.getElementById("msg").textContent.indexOf(${JSON.stringify(entryName)}) < 0`, 8000), await watch.on(`[document.getElementById("rev").textContent, document.getElementById("msg").className, document.getElementById("msg").textContent]`));
    } finally {
      for (const t of tabs) await cdp("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
      bad.server.closeAllConnections?.();
      await new Promise((ok) => bad.server.close(ok));
    }
  }
  // An HD h264 export played in the browser shows the colours the editor drew. Chrome reads an untagged HD h264 file as BT.709 and honours tags, so an export whose pixels
  // were made with another matrix, or one with no tags, shows saturated colours off by tens of levels. Flat patches are read well inside, after a frame was presented.
  // The same patches are read from a plain VP9 .webm export: Chrome does not guess a matrix for VP9, so that row is the one that shows whether the tag is honoured there.
  console.log("export in the browser");
  {
    // TOL: observed on the tagged export, the browser's own conversion is off by up to 12 levels on a saturated primary (green: B 11, blue: R 1, B 243) and by 3 or less elsewhere;
    // the same file untagged gave 39 on green (G 216), 24 on red, 14 on blue and 8 on the skin tone, so under 16 green and red separate the two (the export is read as BT.709 either way, so this row proves the pixels, and the tags rest on the ffprobe rows in codecs).
    const patches = ["#00ff00", "#ff0000", "#0000ff", "#c87850", "#808080"], per = 0.5, TOL = 16;
    const patchDir = join(tmp, "patches");
    api.create(patchDir, { width: 1280, height: 720, fps: 10 });
    await applyLatest(patchDir, patches.map((color) => ({ op: "add_clip", track: "main", type: "color", color, duration: per })));
    for (const file of ["patches.mp4", "patches.webm"]) await api.render(patchDir, { out: join(dir, "renders", file), workers: 1, sheet: false });
    const readPatches = (file: string) => js(`(async function () {
      var v = document.createElement("video"), cv = document.createElement("canvas"), out = [];
      v.muted = true; v.preload = "auto"; v.src = "/files/renders/${file}"; document.body.appendChild(v);
      await new Promise(function (ok, fail) { v.onloadeddata = ok; v.onerror = function () { fail(new Error("the export did not load")); }; });
      cv.width = v.videoWidth; cv.height = v.videoHeight;
      var ctx = cv.getContext("2d", { willReadFrequently: true });
      for (var i = 0; i < ${patches.length}; i++) {
        // a frame counts once the browser presented one after the seek
        var shown = new Promise(function (ok) { v.requestVideoFrameCallback(function () { ok(); }); }), seeked = new Promise(function (ok) { v.onseeked = ok; });
        v.currentTime = (i + 0.5) * ${per};
        await Promise.race([Promise.all([seeked, shown]), new Promise(function (ok, fail) { setTimeout(function () { fail(new Error("no frame presented for patch " + i)); }, 8000); })]);
        ctx.drawImage(v, 0, 0);
        var d = ctx.getImageData(cv.width / 2 - 4, cv.height / 2 - 4, 9, 9).data, s = [0, 0, 0];
        for (var k = 0; k < d.length; k += 4) for (var c = 0; c < 3; c++) s[c] += d[k + c];
        out.push(s.map(function (x) { return Math.round(x / (d.length / 4)); }));
      }
      v.remove();
      return { size: [v.videoWidth, v.videoHeight], px: out };
    })()`).catch((e: Error) => ({ error: e.message }));
    const want = patches.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)));
    for (const [file, what] of [["patches.mp4", "h264"], ["patches.webm", "VP9 (.webm)"]] as const) {
      const got = await readPatches(file);
      const off = got.px ? got.px.map((p: number[], i: number) => Math.max(...p.map((x, c) => Math.abs(x - want[i][c])))) : null;
      console.log(`    ${what}: patches ${patches.join(" ")} read in the browser as ${JSON.stringify(got.px)}, largest difference per patch ${JSON.stringify(off)}`);
      check(`an HD ${what} export, played in the browser, shows every flat patch within the tolerance of the colour the editor drew`,
        got.size?.[0] === 1280 && got.px?.length === patches.length && off.every((x: number) => x <= TOL), { got, want, TOL });
    }
  }
  console.log("motion blur");
  {
    await viewport(1440); await reload(); await lang("en");
    const clipId = load().tracks.find((tr: any) => tr.id === "main").clips[0].id as string;
    const sw = `document.querySelector("#videoblur input")`, combo = `document.querySelector("#side .prop [id=pblur]")`;
    await untilPage("the video's switch", `!!${sw}`);
    check("with nothing selected the inspector offers motion blur for the whole video, off", !(await js(`${sw}.checked`)) && load().settings.motion_blur === undefined);
    await js(`${sw}.click()`);
    check("  switching it on is one edit of the video's settings", await untilFile((tl) => tl.settings.motion_blur === true));
    await untilPage("shown on", `${sw}.checked && ` + atRev(load().revision));
    await clickClip(clipId);
    await click("#itab-anim");
    await untilPage("the clip's row", `!!${combo}`);
    check("  a clip says it follows the video until it has its own value", await js(`${combo}.textContent`) === "As the video (On)", await js(`${combo}.textContent`));
    check("  Off on the clip is saved on the clip", await pick(combo, "Off") && await untilFile((tl) => clipIn(tl, clipId).motion_blur === false) && load().settings.motion_blur === true);
    await untilPage("clip off seen", atRev(load().revision));
    for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
      await lang(l); await viewport(w, h);
      await js(`${combo}.scrollIntoView({ block: "center" }); $("main").scrollLeft = $("main").scrollWidth`);
      check(`  the clip's row is on screen (${l}, ${w} px)`, await js(`(function(){ var b = ${combo}.getBoundingClientRect(); return b.width > 40 && b.left >= 0 && b.right <= innerWidth; })()`));
      await shot(`motion-blur-clip-${l}-${w}`);
      await js(`$("main").scrollLeft = 0`);
    }
    await lang("en"); await viewport(1440);
    await click("#itab-more");
    await untilPage("the full form's row", `!!$("f-motion_blur")`);
    check("  the full form offers the same three states, not a checkbox", await js(`$("f-motion_blur").type !== "checkbox" && $("f-motion_blur").textContent === "Off"`), await js(`$("f-motion_blur").outerHTML.slice(0, 200)`));
    check("  picking On there is saved on the clip", await pick(`$("f-motion_blur")`, "On") && await untilFile((tl) => clipIn(tl, clipId).motion_blur === true));
    await untilPage("clip on seen", atRev(load().revision));
    await js(`$("f-motion_blur").closest(".frow").querySelector("[aria-label^=Clear]").click()`);
    check("  and clearing it leaves the clip with no value of its own", await untilFile((tl) => clipIn(tl, clipId).motion_blur === undefined), clipIn(load(), clipId));
    await reload();
    await untilPage("the switch again", `!!${sw}`);
    for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
      await lang(l); await viewport(w, h);
      await js(`$("videoblur").scrollIntoView({ block: "center" }); $("main").scrollLeft = $("main").scrollWidth`);
      check(`  the video's switch and its words are on screen (${l}, ${w} px)`, await js(`(function(){ var n = $("videoblur"), b = n.getBoundingClientRect(); return b.width > 100 && b.left >= 0 && b.right <= innerWidth + 1 && n.scrollWidth <= n.clientWidth + 1; })()`));
      await shot(`motion-blur-video-${l}-${w}`);
      await js(`$("main").scrollLeft = 0`);
    }
    await lang("en"); await viewport(1440);
    await js(`${sw}.click()`);
    check("  switching it off is saved", await untilFile((tl) => tl.settings.motion_blur === false));
  }
  console.log("smooth slow motion");
  {
    await viewport(1440); await reload(); await lang("en");
    const clipId = load().tracks.find((tr: any) => tr.id === "main").clips.find((c: any) => c.type === "video" && c.enabled !== false).id as string;
    const sw = `document.querySelector("#smoothslow input")`, box = `$("smoothslow")`;
    await applyLatest(dir, [{ op: "update_clip", id: clipId, set: { speed: 1, remove_background: null } }]);
    await untilPage("normal speed seen", atRev(load().revision));
    await clickClip(clipId);
    await click("#itab-speed");
    await untilPage("the smooth switch", `!!${sw}`);
    check("at normal speed the switch is off, disabled, and says why", await js(`(${sw}.disabled || ${sw}.getAttribute("aria-disabled") === "true") && !${sw}.checked && ${box}.textContent.indexOf("slower than 1") > 0`), await js(`${box}.innerHTML.slice(0, 900)`));
    await applyLatest(dir, [{ op: "update_clip", id: clipId, set: { speed: 0.25 } }]);
    await untilPage("slow seen", `${atRev(load().revision)} && !${sw}.disabled`);
    check("  on a slowed clip it is offered with what to look at", await js(`${box}.textContent.indexOf("hands") > 0`), await js(`${box}.textContent`));
    await js(`${sw}.click()`);
    check("  switching it on is one edit of the clip", await untilFile((tl) => clipIn(tl, clipId).smooth_slow_motion === true));
    await untilPage("shown on", `${sw}.checked && ${atRev(load().revision)}`);
    check("  and what preparing costs, before it starts", await untilPage("the estimate", `/about \\d+ s of CPU.*MB/.test(${box}.textContent)`), await js(`${box}.textContent`));
    check("  the preview says it repeats frames and offers Prepare", await untilPage("the warning", `document.body.textContent.indexOf("Repeated frames: needs Prepare") >= 0 && $("prepare").style.display !== "none" && $("vstat").textContent.indexOf("ms/frame") > 0`, 20000));
    for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
      await lang(l); await viewport(w, h);
      await js(`${box}.scrollIntoView({ block: "center" }); $("main").scrollLeft = $("main").scrollWidth`);
      check(`  the switch and its warning are on screen (${l}, ${w} px)`, await js(`(function(){ var n = ${box}, b = n.getBoundingClientRect(); return b.width > 100 && b.left >= 0 && b.right <= innerWidth + 1 && n.scrollWidth <= n.clientWidth + 1; })()`));
      await shot(`smooth-${l}-${w}`);
      await js(`$("main").scrollLeft = 0`);
      await shot(`smooth-status-${l}-${w}`);
    }
    await lang("en"); await viewport(1440);
    await click("#prepare");
    check("  Prepare makes the frames and the warning goes", await untilPage("prepared", `document.body.textContent.indexOf("Repeated frames: needs Prepare") < 0 && $("prepare").style.display === "none"`, 90000));
    await shot("smooth-prepared");
    await click("#itab-speed");
    await untilPage("the switch again", `!!${sw}`);
    await js(`${sw}.click()`);
    check("  switching it off is saved", await untilFile((tl) => !clipIn(tl, clipId).smooth_slow_motion));
  }
  console.log("voice separation");
  {
    const V = await import("../src/vision.ts");
    const real = { ...V.machine };
    // a capable machine, whatever runs the suite: the page shows what the server's machine can do
    Object.assign(V.machine, { platform: "darwin", arch: "arm64", release: "25.0.0", memory: () => 16e9 });
    try {
      ff("-f", "lavfi", "-i", "sine=frequency=440:duration=20", join(media, "talk.wav"));
      await applyLatest(dir, [{ op: "add_clip", track: "music", src: join(media, "talk.wav"), at: 0, duration: 3, id: "talk1" }]);
      await viewport(1440); await reload(); await lang("en");
      const box = `$("stem")`, combo = (k: string) => `document.querySelector('#stem [data-prop="${k}"] [aria-haspopup]')`;
      await clickClip("talk1");
      await click("#itab-audio");
      await untilPage("the control", `!!${box}`);
      check("a clip with sound offers voice or music only; the model is not asked about before one is chosen", await js(`!!${combo("stem")} && !${combo("stem_model")}`), await js(`${box}.innerText`));
      check("  choosing Voice is one edit of the clip, with the default model", await pick(combo("stem"), "Voice") && await untilFile((tl) => clipIn(tl, "talk1").stem === "voice" && !("stem_model" in clipIn(tl, "talk1"))));
      await untilPage("model choice", `!!${combo("stem_model")} && ${atRev(load().revision)}`);
      check("  and then RoFormer can be chosen", await pick(combo("stem_model"), "RoFormer") && await untilFile((tl) => clipIn(tl, "talk1").stem_model === "roformer"));
      check("  where it is chosen: when it is worth it, time, memory and disk for this file, and the licence", await untilPage("the facts",
        `/not for a quick draft/.test(${box}.textContent) && /about 26 s here, up to 5 GB of memory, about 8 MB of disk/.test(${box}.textContent) && /MIT.*not published/.test(${box}.textContent)`), await js(`${box}.textContent`));
      for (const l of ["en", "vi"]) for (const [w, h] of [[1440, 900], [360, 768]]) {
        await lang(l); await viewport(w, h);
        await js(`${box}.scrollIntoView({ block: "center" }); $("main").scrollLeft = $("main").scrollWidth`);
        check(`  the choice and its notes are on screen (${l}, ${w} px)`, await js(`(function(){ var n = ${box}, b = n.getBoundingClientRect(); return b.width > 100 && b.left >= 0 && b.right <= innerWidth + 1 && n.scrollWidth <= n.clientWidth + 1; })()`),
          await js(`JSON.stringify({ b: ${box}.getBoundingClientRect(), sw: ${box}.scrollWidth, cw: ${box}.clientWidth, w: innerWidth })`));
        await shot(`voice-${l}-${w}`);
        await js(`$("main").scrollLeft = 0`);
      }
      // consent names the model, its size and the packages' size; Cancel fetches nothing
      const enList = /mel_band_roformer \(~913\.11 MB \+ Python packages: ~218 MB to download, ~850 MB on disk\)/, viList = /mel_band_roformer \(~913\.11 MB \+ gói Python: tải ~218 MB, chiếm ~850 MB đĩa\)/;
      for (const [l, w, want] of [["en", 1440, enList], ["vi", 360, viList], ["vi", 1440, viList]] as const) {
        await lang(l); await viewport(w, w === 360 ? 768 : 900);
        await js(`$("prepare").style.display = ""; $("prepare").click()`);
        await untilPage("consent dialog", `$("consent").open`);
        check(`  Prepare asks first, naming the model, its size and the packages (${l}, ${w} px)`, want.test(await js(`$("clist").textContent`) as string), await js(`$("clist").textContent`));
        check(`    with no error behind the dialog (${l}, ${w} px)`, (await js(`$("msg").className`)) !== "err", await js(`$("msg").textContent`));
        await shot(`voice-consent-${l}-${w}`);
        await click("#cno");
        await untilPage("closed", `!$("consent").open && !__off("prepare")`);
      }
      await lang("en"); await viewport(1440);
      Object.assign(V.machine, { memory: () => 4e9 });
      await reload(); await clickClip("talk1"); await click("#itab-audio");
      check("  on a computer with too little memory the reason and the way back are shown", await untilPage("refusal", `!!${box} && /too little memory.*Choose Spleeter/.test(${box}.textContent)`), await js(`${box} && ${box}.textContent`));
      await shot("voice-nomemory-en-1440");
      check("  going back to Spleeter removes the field", await pick(combo("stem_model"), "Spleeter") && await untilFile((tl) => !("stem_model" in clipIn(tl, "talk1"))));
      // a video whose sound is detached: the choice belongs to the audio clips that are heard, as separate_audio puts it
      Object.assign(V.machine, { memory: () => 16e9 });
      ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2", "-f", "lavfi", "-i", "sine=duration=2", "-pix_fmt", "yuv420p", join(media, "talkv.mp4"));
      await applyLatest(dir, [{ op: "add_track", id: "vtalk", kind: "video" }, { op: "add_clip", track: "vtalk", src: join(media, "talkv.mp4"), at: 0, id: "talkv" }, { op: "detach_audio", id: "talkv" }]);
      const heard = (tl: any) => tl.tracks.flatMap((t: any) => t.clips).find((c: any) => c.attach_to === "talkv" && c.type === "audio");
      await reload(); await clickClip("talkv"); await click("#itab-audio");
      await untilPage("the control on the video", `!!${box}`);
      check("on a video with detached audio, Voice goes to the audio clip that is heard", await pick(combo("stem"), "Voice") && await untilFile((tl) => heard(tl)?.stem === "voice" && !("stem" in clipIn(tl, "talkv"))), JSON.stringify([clipIn(load(), "talkv"), heard(load())]));
      check("  and so does the model, which the video's control then shows", await untilPage("model choice", `!!${combo("stem_model")} && ${atRev(load().revision)}`) && await pick(combo("stem_model"), "RoFormer")
        && await untilFile((tl) => heard(tl)?.stem_model === "roformer" && !("stem_model" in clipIn(tl, "talkv"))) && await untilPage("shown", `${atRev(load().revision)} && ${combo("stem_model")}.textContent.indexOf("RoFormer") >= 0`), JSON.stringify(heard(load())));
      check("  clearing it there gives the whole sound back", await js(`(function(){ var b = document.querySelector('#stem [data-prop="stem"] button[aria-label^="Clear"]'); if (b) b.click(); return !!b; })()`) && await untilFile((tl) => [heard(tl), clipIn(tl, "talkv")].every((c) => !("stem" in c) && !("stem_model" in c))), JSON.stringify(heard(load())));
    } finally { Object.assign(V.machine, real); }
  }
  console.log("pin to a surface");
  await pinRows();

  check("no page exceptions", consoleErrors.length === 0, consoleErrors);
  await shot("final");
  console.log("containment");
  // 192.0.2.1 is a documentation address: the contained browser must be refused at the network layer, before anything leaves the host
  await page("Network.enable");
  const probe = async (url: string) => {
    const r = await js(`(async function(){var t=performance.now();try{await fetch(${JSON.stringify(url)},{mode:"no-cors",cache:"no-store",signal:AbortSignal.timeout(3500)});return {outcome:"ok",ms:performance.now()-t}}catch(e){return {outcome:"failed",ms:performance.now()-t}}})()`);
    await sleep(100);
    return { ...r, errorText: netError.get(url) };
  };
  const reachable = await probe(ui.url);
  // Navigate off the CSP-hardened UI page so the outbound probe reaches Chrome's network layer and proves sandbox-exec blocks outbound sockets
  await page("Page.navigate", { url: "data:text/html,<!doctype html>" });
  await sleep(150);
  const outside = await probe("http://192.0.2.1/");
  check("the browser reaches the suite's own loopback page, and the check does not call that refused", reachable.outcome === "ok" && !refusedAtOnce(reachable), reachable);
  check("a fetch to an address outside the host is refused at once by the network layer", refusedAtOnce(outside), outside);
  console.log(`    the browser reported ${outside.errorText} after ${Math.round(outside.ms)} ms`); // recorded, so a lane log shows which error the refusal is
} finally {
  ws?.close();
  chrome.kill();
  const gone = await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]);
  console.log(`chrome pid ${chrome.pid} ${gone ? "closed" : "did not close, SIGKILL"}`);
  if (!gone) { chrome.kill("SIGKILL"); await Promise.race([exited, sleep(5000)]); }
  ui.server.closeAllConnections?.();
  await new Promise((ok) => ui.server.close(ok));
  if (!process.argv.includes("--keep")) await removeTmp(tmp);
}
console.log(failures() ? `\n${failures()} FAILED` : "\nall ui-browser checks passed");
process.exit(failures() ? 1 : 0);
