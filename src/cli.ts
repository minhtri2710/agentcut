#!/usr/bin/env node
// `agentcut` CLI. Prints exactly one JSON object on stdout; progress goes to stderr.
// Exit codes: 0 ok · 1 edit/validation error · 2 usage error · 3 internal error.
import { existsSync, readFileSync, statSync, writeSync } from "node:fs";
import { extname } from "node:path";
import { recordCall } from "./feedback.ts";
import { FEEDBACK_KINDS } from "./feedback-kinds.ts";
import type { DownloadProgress } from "./prepare.ts";
import { CODEC_NAMES, extsOf, formatOfExt, INTERCHANGE_FORMATS, INTERCHANGE_NAMES, QUALITIES, RENDER_EXTS, SUB_FORMATS, SUB_NAMES } from "./formats.ts";
import { EditError, PRESETS, setDotted } from "./model.ts";
import { notice } from "./notice.ts";
import { compiled, installComplete } from "./proc.ts";
import { VERSION } from "./version.ts";
const BOOL = new Set(["pretty", "json", "text", "dry-run", "allow-invalid", "allow-large-delete", "guides", "draft", "no-sheet", "quiet", "markers", "full", "empty", "fast", "help", "version", "ripple", "alpha", "keep-attached", "subtitles", "spectrogram", "no-black", "allow-download", "copy", "plan", "include-unused", "words", "subjects", "include-excluded", "preview", "clear-hit", "bake", "loop"]);
// bare flag, or a value when the next argument is not a flag: `prepare --status` vs `feedback resolve ID --status wontfix`; `feedback summary --md [FILE]`
const OPT = new Set(["md", "status"]);
// value flags; any other --flag is a usage error (a dropped flag would silently change what runs)
const VALUE = new Set(["preset", "width", "height", "fps", "name", "ops", "revision", "scale", "times", "every", "count", "cols", "tile-width", "format", "ids", "beats", "min-shot", "max-shot", "cps", "source", "start", "end", "model", "frames", "pad", "quality", "workers", "codec", "threshold", "noise-db", "min-silence", "language", "port", "max-mb", "older-than", "voice", "rate", "lang", "days", "limit", "kind", "note", "title", "details", "area", "severity", "suggestion", "project", "output", "author", "why", "select", "tags", "asset", "protect", "region", "only", "min", "max", "picks", "captions", "search", "duration", "variation", "pitch", "brightness", "min-seconds", "max-seconds", "min-bpm", "max-bpm", "min-lufs", "max-lufs", "keep-silence", "fillers", "query", "from"]);

const HELP = `agentcut ${VERSION} - agent-first video editor (JSON timeline · CLI + MCP)

Start here:  agentcut guide
Project:     init DIR [--preset ${Object.keys(PRESETS).join("|")}] · info [--text|--json] · validate · undo [n] · redo [n] · history
Edit:        apply FILE|- [--ops JSON] [--dry-run] · op NAME key=value... · add key=value... · set ID key=value... · rm ID
             --revision N is required (missing_revision without it; a dry run may leave it out) on apply/op/add/set/rm/undo/redo/beats --markers: the revision you last read, from info or
             from the previous result's "revision" (init returns 0). If the project moved past N the call fails with code "conflict", names who changed what, and changes nothing
             (undo needs no revision only while project.json is damaged; prepare takes none)
             --author NAME (or $AGENTCUT_AUTHOR) is required, --dry-run too, on apply/op/add/set/rm/undo/redo/prepare (not --status)/beats --markers: who made the change, kept in the history
             --only ID,ID (apply/op, optional): the existing clips this batch may change (--only= allows only additions); changing any other clip, settings, an existing
             track or a marker is refused with code out_of_scope and nothing is saved. Clips that only shift or follow the edit, and new clips, are fine
             a batch that would delete a large part of the timeline (3+ clips making half of the clips or of their seconds) is refused with code large_delete and nothing is saved
             (--dry-run too): --allow-large-delete (apply/op/rm) or --only naming every deleted clip applies it, when the person asked for that deletion
             --why TEXT (apply/op, optional): one line, up to 500 characters, on why the batch was made; history, undo and redo list it with the entry (apply_direction and apply_template record their own when none is given)
Import:      import PATH... [--plan] [--select a,b] [--copy]  (files and folders, in one batch:
             --plan lists every file and what would happen to it (new, in_project, duplicate, unsupported with the reason) and writes nothing; without it the new
             files (or --select, names from the plan) are probed and imported as one undo step; needs --revision and --author)
Look:        frame T [-o out.jpg|.png] [--scale 0.5 | --region x,y,w,h] [--guides] (--region: that part of the canvas, px or %, from full-scale pixels) · sheet [--every 1|--times a,b|--count 12] [--guides] (default: hook, shots, text and transitions; check tiles and uncovered) · scopes T [-o out.jpg] (waveform/vectorscope/histogram + stats)
Check:       review [--beats music|a,b,..] [--min-shot 0.4] [--max-shot 6] [--cps 15] [--no-black] [--loop] [--quiet]
             layout [--ids t1,t2] [--protect '[{"region":[x,y,w,h],"start":S,"end":S}]'] [--preview] [-o DIR]  (where each text/captions clip can sit: clear of
             the subject in cached subject analyses (nothing runs), protected regions and app UI, readable on the picture; writes nothing: apply its ops)
             audio [--source F] [--spectrogram] [--start S --end S] [-o a.png] · motion [--start S --end S] [--frames 10] [-o m.jpg]
Prepare:     prepare [--status] [--quiet] [--allow-download]  (compute mattes / vision tracks / stems that remove_background, auto_reframe, track_to, pin_to,
             separate_audio need, and the frames of smooth_slow_motion; preview and render fail with code not_prepared until it ran (a preview draws
             repeated frames for missing smooth_slow_motion), audio-only renders only for missing stems)
             cache [info] · cache prune [--max-mb N] [--older-than 7d] [--area cache|previews|proxies|shared] [--dry-run]  (generated files only: stale, then unreferenced
             first; never media, exports, fonts or history, nor a file an open reader holds; info lists them all by owner and kind, and what a prune frees.
             proxies and shared are the user cache's, for every project, and only go when named: shared = HDR LUTs and analyses made with no project open)
Export:      render [-o out${RENDER_EXTS.join("|")}] [--start S --end S] [--draft] [--fast] [--quality ${QUALITIES.join("|")}]
                    [--codec ${CODEC_NAMES.join("|")}] [--alpha] [--subtitles] [--workers N] [--no-sheet]
             (the result has has_audio, contact_sheet in previews/ and loudness; a timeline with no audible clip gets no audio track)
             captions -o subs${extsOf(SUB_FORMATS, "|subs")} [--ids cap1,cap2]  (subtitle file from captions clips, timeline times)
             export -o edit${extsOf(INTERCHANGE_FORMATS, "|edit")} [--bake [--dry-run]]  (hand off to Final Cut Pro / DaVinci Resolve / Premiere; --bake renders
             what the format cannot carry to media files beside it, so it looks and sounds like the render; --dry-run: their list, size and time, nothing written)
             package DIR [--revision N] [--include-unused]  (a portable copy: a new project folder with the current timeline and every file it uses under
             relative paths, cached mattes, stems and smooth slow motion frames included; revision 0, no history; omitted lists what could not be copied and why)
Analyze:     probe F · beats F [--markers] [--full] (--full: every beat, else the first 64) · scenes F · silence F · loudness F · transcribe F [--language vi] [--model M] [--start S --end S] · subject F [--fps 6] [--allow-download]
             (subject: a face found by YuNet, with a confidence score, else the most salient region; its 0.23 MB model is fetched only with --allow-download;
             cached in the project when one is found, so auto_reframe on a clip covering the same range at the same fps reuses it)
Words:       words ID  (a video/audio clip's words with their place in the transcript and on the timeline, and takes said again with which would stay; transcribes
             when nothing is saved. Cut with op cut_words, no timeline seconds: op cut_words id=ID transcript=HASH ranges='[[4,7]]')
Rough cut:   suggest-cuts ID [--min-silence 1] [--keep-silence 0.5] [--fillers um,uh]  (filler words, long silences and takes said again as one list; changes nothing.
             Cut the ones you pick in one undo step: op rough_cut id=ID list=HASH cuts='[1,3]', with the same settings)
Zooms:       suggest-zooms ID  (where a screen recording clip is worth zooming in: typing, a menu or dialog opening; changes nothing. Apply the ones
             you want as their add_zoom ops in one batch: apply ops.json)
Moments:     moments index [--ids a,b] [--words] [--subjects]  (measure the project's media once per file version: shots, sharpness, motion, light, sound, duplicates;
             --words transcribes, --subjects finds faces) · moments find ["words"] [--tags face,static] [--asset ID] [--limit 20] [--include-excluded]
             (searches labels from annotate_moment, transcript words, file names and the measured tags; there is no visual concept model)
Passages:    read-speech [--asset ID] [--query "words"] [--from N] [--limit 50]  (a recording's speech as numbered sentences with times, from
             moments index --words; changes nothing; op add_passages puts picks of them on the timeline, guide passages)
Shorts:      shorts suggest [--asset ID] [--min 15] [--max 60] [--limit 10]  (ranked stretches of one source video that could stand alone, from
             moments index --words; heuristic; changes nothing)
             shorts make --picks '[{"start":12.5,"end":47,"title":"..."}]' -o DIR [--asset ID] [--preset shorts] [--captions PRESET|off]  (each pick as its own
             new project folder in DIR; renders nothing, the source project is unchanged)
Voice/fonts: tts "text" -o out.wav [--voice Linh] · voices [--lang vi] · fonts [query]
Sound FX:    sfx whoosh|riser|pop|hit -o out.wav [--duration S] [--variation N] [--pitch SEMITONES]  (hear one; op add_sound_effect kind=... at=... puts it on the timeline)
Your sounds: sounds [list] · sounds add DIR · sounds remove DIR · sounds find ["words"] [--kind one_shot|loop|music|bed] [--brightness low|mid|high] [--clear-hit]
             [--min-seconds N] [--max-seconds N] [--min-bpm N] [--max-bpm N] [--min-lufs N] [--max-lufs N] [--limit 8]  (your own folders, for every project;
             measured on this computer, nothing in them is written; a find measures for about 20 s: run it again while it says remaining > 0;
             op place_sound src=... at=... on_beat=true lands a sound's hit)
Watch:       ui [DIR] [--port 4810]  (local web UI on 127.0.0.1: timeline, viewer, inspector, live sync with agent edits; a folder with no project: a dashboard of the projects in it)
Reference:   guide · schema [TYPE] · ops [NAME... | --search "words"] · capabilities · mcp (start the MCP server on stdio)
             (ops NAME...: only those ops; --search: the best matches in full, the others by name; schema TYPE: one clip type's fields, units and enums)
Feedback:    feedback add kind=${FEEDBACK_KINDS.join("|")} title="..." [details=... suggestion=... area=... severity=...]
             feedback summary [--md out.md] [--days N] · feedback list [--status open|all] · feedback resolve ID [--status wontfix] [--note ...]
Global:      -p/--project DIR (or $AGENTCUT_PROJECT, or nearest folder with project.json) · --pretty`;

/** `missing`: the value flags that were given no value: the end of the arguments, or another flag, came where the value should be (a value that is
 *  a negative number, `--start -1`, is a value; one that starts with `--` is written `--flag=--value`). Such a flag takes nothing, so the flag after it still parses. */
function parseArgs(argv: string[]) {
  const flags: Record<string, any> = {}, pos: string[] = [], missing: string[] = [];
  const flagLike = (s: string | undefined) => s === undefined || s.startsWith("--") || s === "-o" || s === "-p" || s === "-h";
  const take = (i: number, name: string) => (flagLike(argv[i + 1]) ? void missing.push(name) : argv[i + 1]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-o") { flags.output = take(i, "-o"); if (flags.output !== undefined) i++; }
    else if (a === "-p") { flags.project = take(i, "-p"); if (flags.project !== undefined) i++; }
    else if (a === "-h") flags.help = true;
    else if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (v !== undefined) flags[k] = (BOOL.has(k) || OPT.has(k)) && (v === "false" || v === "true") ? v === "true" : v;
      else if (BOOL.has(k) && !(k === "json" && /^\s*\{/.test(argv[i + 1] ?? ""))) flags[k] = true; // a switch takes no value; only --json may, a JSON object (op --json '{...}'): bad JSON there is bad_json
      else if (OPT.has(k) && !(argv[i + 1] ?? "-").startsWith("-")) flags[k] = argv[++i];
      else if (OPT.has(k)) flags[k] = true;
      else if (VALUE.has(k)) { flags[k] = take(i, a); if (flags[k] !== undefined) i++; }
      else flags[k] = argv[++i]; // an unknown flag (main refuses it by name), or --json followed by text that opens a JSON object, which is its value
    } else pos.push(a);
  }
  return { flags, pos, missing };
}

const val = (s: string) => { try { return JSON.parse(s); } catch { return s; } };
function kv(pairs: string[]) {
  const out: Record<string, any> = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i < 0) throw new EditError(`expected key=value, got '${p}'`, "usage", "e.g. text='Hello' duration=3 stroke.width=6");
    setDotted(out, p.slice(0, i).trim(), val(p.slice(i + 1)));
  }
  return out;
}

/** A positional the command needs, as `form` shows it (op NAME key=value...): missing is usage. A NAME or ID that is a key=value field (notName), or a
 *  NAME that is JSON (op names are known words; a clip id is free text and may start with [), is usage too: never run or looked up as a name.
 *  A FILE (file) may hold anything. `hint`: what to do instead, for the command's own kind of name. */
const notName = (v: string, what: string) => v.includes("=") || (what === "NAME" && /^\s*[[{]/.test(v));
function need(v: string | undefined, what: string, form: string, o: { file?: boolean; hint?: string } = {}): string {
  const cmd = form.slice(0, form.indexOf(what)).trim(), hint = o.hint ?? `e.g. agentcut ${form}`;
  if (v === undefined || v === "") throw new EditError(`${cmd} needs ${what}: agentcut ${form}`, "usage", hint);
  if (!o.file && notName(v, what)) throw new EditError(`${cmd} needs ${what} before the key=value fields, got ${JSON.stringify(v)}: agentcut ${form}`, "usage", hint);
  return v;
}
/** set/rm: the form, and the route for an id the positional cannot carry (one holding =): `op` with its fields as JSON, the command's switches among them.
 *  The id is a placeholder that is not JSON until it is replaced (any string is a valid clip id), so the route run unedited is bad_json and changes nothing. */
const ID_SLOT = "<the clip id as a JSON string>";
const clipHint = (form: string, op: string, fields: Record<string, unknown>) => {
  const rest = JSON.stringify(fields).slice(1); // "}" or the fields after the id
  return `e.g. agentcut ${form}; an id holding = goes in the op's --json, with ${ID_SLOT} replaced by it, e.g. "a=b": agentcut op ${op} --json '{"id":${ID_SLOT}${rest === "}" ? "" : ","}${rest}'`;
};

/** The op the command line names, with its fields: a field `op` naming another op is refused, never run in its place (the call is logged under the command line's name). */
function named(op: string, fields: Record<string, any>) {
  if ("op" in fields && fields.op !== op) throw new EditError(`the command line names op ${op}, so its fields cannot name op ${JSON.stringify(fields.op)}`, "usage", "run each op as its own call (agentcut op NAME ...), or leave op out of the fields");
  return { ...fields, op };
}

let pretty = false;
const call = { cmd: "", t0: performance.now(), ops: undefined as string[] | undefined };
let printed = false;
// exits from the write callback: a pipe may take the bytes after write() returns, and process.exit() would cut them; callers `return emit(...)`.
// One object per run: the first emit wins (a signal's report and the command's own result can race).
// `second`: a second signal arrived before anything was printed: one synchronous write, then out at once by that signal.
function emit(obj: unknown, code = 0, second?: { sig: NodeJS.Signals; n: number }) {
  if (printed) return;
  printed = true;
  const text = JSON.stringify(obj, null, pretty ? 2 : undefined) + "\n";
  if (second) {
    try { writeSync(1, text); } catch { /* the reader is gone */ }
    try { recordCall("cli", call.cmd, performance.now() - call.t0, obj, call.ops ? { ops: call.ops } : {}); } catch { /* the report is out; leaving is what counts */ }
    return leave(128 + second.n, second.sig);
  }
  recordCall("cli", call.cmd, performance.now() - call.t0, obj, call.ops ? { ops: call.ops } : {});
  process.stdout.write(text, () => leave(signalled ? 128 + signalled.n : code, signalled?.sig));
}
// SIGHUP is left alone: a closed terminal ends the process as it always did, and `nohup agentcut render &` keeps working
const SIGNALS = [["SIGINT", 2], ["SIGTERM", 15]] as const;
/** the first signal that stopped the run, once one arrived: after it every result is reported as its `aborted` error, whatever failed */
let signalled: { sig: NodeJS.Signals; n: number; reason: EditError } | undefined;
/** The one way out. After a signal the process dies by that signal again (a shell loop or a parent sees a signal death, as before the handlers), the
 *  exit status 128 + n still reads the same; win32 has no signal to re-raise, so there the exit status alone carries it. `process.exit` also covers a
 *  runtime that survives the re-raise. */
function leave(code: number, sig?: NodeJS.Signals): never {
  if (sig && process.platform !== "win32") {
    for (const [s] of SIGNALS) process.removeAllListeners(s);
    process.kill(process.pid, sig);
  }
  return process.exit(code);
}
function fail(e: any) {
  if (signalled) return emit({ ok: false, error: (e instanceof EditError && e.code === "aborted" ? e : signalled.reason).toJSON() }, 128 + signalled.n); // an abort error may carry a hint of its own
  if (e instanceof EditError) return emit({ ok: false, error: e.toJSON() }, e.code === "usage" ? 2 : 1);
  if (e instanceof SyntaxError) return emit({ ok: false, error: { code: "bad_json", message: e.message, hint: "ops must be valid JSON" } }, 2);
  return emit({ ok: false, error: { code: "internal", message: `${e?.name}: ${e?.message}`, hint: "this is an AgentCut bug: it was logged; please also run `agentcut feedback add kind=bug title=...` with what you were doing", ...(process.env.AGENTCUT_DEBUG ? { trace: e?.stack } : {}) } }, 3);
}

const isJsonOps = (s: string) => { try { const v = JSON.parse(s); return v !== null && typeof v === "object"; } catch { return false; } };
async function readOps(pos: string[], inline: string | undefined) {
  const [file] = pos, unread = inline ? pos : pos.slice(1); // an argument left unread would change what runs: a folder after FILE is not the project that gets edited
  const RIGHT = "the project is named with -p DIR: agentcut apply ops.json -p DIR --revision N --author NAME";
  if (file !== undefined && file !== "-" && existsSync(file) && statSync(file).isDirectory()) throw new EditError(`apply takes a file of ops, and ${file} is a folder`, "usage", RIGHT);
  if (unread.length) throw new EditError(`apply reads one FILE, '-' or --ops, so it would not read ${JSON.stringify(unread[0])}`, "usage", RIGHT);
  let text: string;
  if (inline) text = inline;
  else if (!file) throw new EditError("apply needs its ops: agentcut apply FILE|- [--ops JSON]", "usage", "pass a JSON file, '-' to read them from stdin, or --ops '[...]'"); // never a silent wait on a terminal
  else {
    if (file !== "-" && !existsSync(file) && isJsonOps(file)) throw new EditError("apply takes a file path, not JSON: the ops given in its place were not read", "usage", "pass them with --ops '[...]', as a JSON file, or on stdin with '-'");
    if (file !== "-" && !existsSync(file)) throw new EditError(`ops file not found: ${file}`, "not_found", "pass a JSON file, '-' for stdin, or --ops '[...]'");
    try {
      if (file === "-") { const b: Buffer[] = []; for await (const c of process.stdin) b.push(c); text = Buffer.concat(b).toString("utf8"); }
      else text = readFileSync(file, "utf8");
    } catch (e: any) {
      throw new EditError(`cannot read the ops from ${file === "-" ? "stdin" : file}: ${e.code ?? e.message}`, "bad_arg", "pass a JSON file you can read, '-' for stdin, or --ops '[...]'");
    }
  }
  const data = JSON.parse(text), list = Array.isArray(data) ? data : data?.ops ?? [data];
  if (!Array.isArray(list)) throw new EditError("the ops are not a list", "bad_arg", 'give [{"op": ...}, ...], {"ops": [...]} or one op object');
  return list;
}

/** The report of a stop that did not wait for the command to clean up (a second signal, or the grace time): its temporary files may remain. */
const leftovers = (reason: EditError) => new EditError(reason.message, "aborted", "the command was stopped before it finished, so what it had made may remain: a render's scratch in .agentcut/tmp is removed by the next render, prepare or `agentcut cache prune`; a reserved or partly written output file stays beside the output path until you delete it");
const SIGNAL_WRITE_MS = 500; // how long a second signal lets a result in flight finish
const SIGNAL_GRACE_MS = 4000; // render workers stop their children within 1.5 s (proc.ts); the run does not wait for more than this
/** The first SIGINT/SIGTERM aborts `stop`, which the long api calls take, so they stop their children and remove their temp files and reserved
 *  output. Whatever the command then does, the one JSON object is its `aborted` error (a command that finishes cleanly still prints its result), and
 *  the process ends by the signal (see leave). A command that has not ended after the grace time is reported the same way. A second signal prints an `aborted` object
 *  with one synchronous write and leaves at once, with no cleanup (the next render, prepare or `cache prune` removes only the scratch in .agentcut/tmp), except while the result is being written: then it waits for the write, at most SIGNAL_WRITE_MS. */
function onSignals() {
  const stop = new AbortController();
  for (const [sig, n] of SIGNALS) process.on(sig, () => {
    if (signalled) { // the result is already being written: leave when the write is done (emit's callback), or after SIGNAL_WRITE_MS; a reader that has stopped reading still gets a cut object then, and SIGKILL cannot be helped
      if (printed) return void setTimeout(() => leave(128 + n, sig), SIGNAL_WRITE_MS);
      return emit({ ok: false, error: leftovers(signalled.reason).toJSON() }, 128 + n, { sig, n });
    }
    const reason = new EditError(`interrupted by ${sig}`, "aborted", "the command was stopped; its temporary files were removed"); // said only by a command that ended and cleaned up
    signalled = { sig, n, reason };
    stop.abort(reason);
    setTimeout(() => fail(leftovers(reason)), SIGNAL_GRACE_MS);
  });
  process.stdout.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE" && e.code !== "ERR_STREAM_DESTROYED") throw e; });
  return stop.signal;
}

/** A numeric flag or argument: a value that is not a number is a usage error (never NaN, which JSON writes as null). */
function num(v: any, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n)) throw new EditError(`${name} must be a number, got ${JSON.stringify(v)}`, "usage", "pass a plain number, e.g. 30 or 0.5");
  return n;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "__reaper") { const { runReaper } = await import("./reaper.ts"); runReaper(argv[1], argv[2], argv[3]); return; }
  if (argv[0] === "__segment") { const { runSegmentMain } = await import("./segment-worker.ts"); await runSegmentMain(argv[1]); return; }
  const { flags: f, pos, missing } = parseArgs(argv);
  pretty = !!f.pretty || !!process.stdout.isTTY;
  const cmd = pos.shift();
  call.cmd = cmd === "op" && pos[0] && !notName(pos[0], "NAME") ? pos[0] : cmd ?? ""; // an op call is logged under its NAME, never under a field given in its place
  if (f.version || cmd === "version") { console.log(VERSION); return; }
  if (!cmd || f.help || cmd === "help") { console.log(HELP); return; }
  if (cmd === "guide" || cmd === "docs") {
    const { GUIDE_TOPIC_NAMES, guideText } = await import("./docs.ts");
    const body = guideText(pos[0]);
    if (body === null) return emit({ ok: false, error: { code: "usage", message: `unknown guide topic '${pos[0]}'`, hint: `topics: ${GUIDE_TOPIC_NAMES.join(", ")}, all` } }, 2);
    console.log(body);
    return;
  }
  if (cmd === "mcp") { const { startMcp } = await import("./mcp.ts"); await startMcp(); return; }
  installComplete();
  const bad = Object.keys(f).filter((k) => cmd === "sheet"
    ? !["project", "output", "pretty", "json", "times", "every", "count", "cols", "tile-width", "guides"].includes(k)
    : !BOOL.has(k) && !OPT.has(k) && !VALUE.has(k));
  if (cmd === "sheet" && pos.length) return emit({ ok: false, error: { code: "usage", message: "sheet takes no positional arguments", hint: "pass --times a,b or -o out.jpg" } }, 2);
  if (bad.length) return emit({ ok: false, error: { code: "usage", message: `unknown flag${bad.length > 1 ? "s" : ""}: ${bad.map((k) => "--" + k).join(" ")}`, hint: "run `agentcut help` for the flags of each command" } }, 2);
  if (missing.length) return emit({ ok: false, error: { code: "usage", message: `${missing.join(" ")} ${missing.length > 1 ? "need" : "needs"} a value`, hint: "write the value right after the flag (--author NAME), or join it with = (--author=NAME; for -o and -p the long forms --output=FILE and --project=DIR); a value that starts with -- needs the = form" } }, 2);
  if (f.region !== undefined && cmd !== "frame") return emit({ ok: false, error: { code: "usage", message: `${cmd} does not take --region`, hint: "frame T --region x,y,w,h shows one part of a frame" } }, 2);
  if (f.only !== undefined && cmd !== "apply" && cmd !== "op") return emit({ ok: false, error: { code: "usage", message: `${cmd} does not take --only`, hint: "use apply or op, which take --only" } }, 2);
  if (typeof f.json === "string" && cmd !== "op") return emit({ ok: false, error: { code: "usage", message: `--json takes JSON only after op NAME (op NAME --json '{...}'); for ${cmd} it is a switch, so the JSON after it was not read`, hint: "pass apply its ops with --ops '[...]', as a JSON file, or on stdin with '-'" } }, 2);
  const api = await import("./api.ts");
  const { declaredAuthor, requireRevision: needRevision } = await import("./project.ts");
  const requireRevision: (v: unknown) => void = needRevision; // an assertion function can be called only through an annotated name
  const P = f.project;
  // who is making the change: --author, else $AGENTCUT_AUTHOR; neither is missing_author, a value that is given and refused is bad_author (read only by the commands that write history, --dry-run included)
  const who = () => declaredAuthor(f.author ?? process.env.AGENTCUT_AUTHOR);
  // the revision the edit is based on (--revision N): required like the author, read before any work (a stdin read, an analysis); only a dry run may leave it out
  const based = (dry?: boolean) => { const r = num(f.revision, "--revision"); if (!dry) requireRevision(r); return r; };
  const list = (v: unknown) => (v === undefined ? undefined : String(v).split(",").map((s) => s.trim()).filter(Boolean));
  const only = () => list(f.only);
  const signal = cmd === "ui" ? undefined : onSignals(); // ui is a server: a signal ends it the default way
  let last = 0;
  const progress = f.quiet ? undefined : (d: number, n: number, download?: DownloadProgress) => { const now = Date.now(); if (now - last > 400 || d === n || (download && download.bytes === download.total_bytes)) { last = now; notice(JSON.stringify({ progress: +(d / n).toFixed(3), frame: d, frames: n, ...(download && { download }) })); } }; // render, prepare, review: one line per 0.4 s on stderr
  let res: any;
  try {
    switch (cmd) {
      case "init": res = api.create(pos[0] ?? ".", { preset: f.preset, width: num(f.width, "--width"), height: num(f.height, "--height"), fps: num(f.fps, "--fps"), name: f.name, empty: f.empty }); break;
      case "info": case "show": case "status":
        res = await api.info(P, f.json ? "both" : "summary");
        if (f.text) { console.log(res.summary); return; }
        break;
      case "apply": { const author = who(), revision = based(f["dry-run"]); res = await api.apply(P, await readOps(pos, f.ops).then((l) => { call.ops = l.map((o: any) => o?.op); return l; }), { dryRun: f["dry-run"], allowInvalid: f["allow-invalid"], allowLargeDelete: f["allow-large-delete"], revision, author, why: f.why, only: only(), signal }); break; }
      case "op": { const name = need(pos.shift(), "NAME", "op NAME key=value...", { hint: "e.g. agentcut op add_marker t=2, or op NAME --json '{...}'; a list of ops goes to apply --ops '[...]'" }); res = await api.apply(P, [named(name, { ...(typeof f.json === "string" ? JSON.parse(f.json) : {}), ...kv(pos) })], { dryRun: f["dry-run"], author: who(), why: f.why, revision: based(f["dry-run"]), only: only(), allowLargeDelete: f["allow-large-delete"], signal }); break; }
      case "add": res = await api.apply(P, [named("add_clip", kv(pos))], { author: who(), revision: based(), signal }); break;
      case "set": res = await api.apply(P, [{ op: "update_clip", id: need(pos.shift(), "ID", "set ID key=value...", { hint: clipHint("set ID key=value...", "update_clip", { set: { KEY: "VALUE" } }) }), set: kv(pos) }], { author: who(), revision: based(), signal }); break;
      case "rm": { // the hint's route keeps the switches: without keep_attached it would remove the attached clips, without ripple leave the gap
        const sw = { ripple: !!f.ripple, keep_attached: !!f["keep-attached"] };
        res = await api.apply(P, [{ op: "remove_clip", id: need(pos[0], "ID", "rm ID [--ripple] [--keep-attached]", { hint: clipHint("rm ID [--ripple] [--keep-attached]", "remove_clip", sw) }), ...sw }], { author: who(), revision: based(), allowLargeDelete: f["allow-large-delete"], signal }); break;
      }
      case "validate": { const v = await api.validate(P); return emit({ ok: v.valid, ...v }, v.valid ? 0 : 1); }
      case "frame": res = await api.frame(P, pos[0] ?? 0, { out: f.output, scale: num(f.scale, "--scale"), region: f.region === undefined ? undefined : String(f.region).split(","), guides: f.guides, signal }); break;
      case "scopes": res = await api.scopes(P, pos[0] ?? 0, { out: f.output, scale: num(f.scale, "--scale"), signal }); break;
      case "sheet": res = await api.sheet(P, { times: f.times, every: num(f.every, "--every"), count: num(f.count, "--count"), cols: num(f.cols, "--cols"), out: f.output, tileWidth: num(f["tile-width"], "--tile-width"), guides: f.guides, signal }); break;
      case "captions": case "export-captions": res = await api.exportCaptions(P, { out: f.output, format: f.format, ids: f.ids ? String(f.ids).split(",") : undefined, signal }); break;
      case "review": res = await api.review(P, { beats: f.beats, minShot: num(f["min-shot"], "--min-shot"), maxShot: num(f["max-shot"], "--max-shot"), cps: num(f.cps, "--cps"), black: !f["no-black"], loop: f.loop, signal,
        progress }); break;
      case "audio": res = await api.audioCheck(P, { source: f.source ?? pos[0], spectrogram: f.spectrogram, start: f.start, end: f.end, width: num(f.width, "--width"), minSilence: num(f["min-silence"], "--min-silence"), out: f.output, signal }); break;
      case "layout": {
        let protect: unknown;
        if (f.protect !== undefined) try { protect = JSON.parse(String(f.protect)); } catch { throw new EditError("--protect is a JSON list of {region: [x, y, w, h], start?, end?}", "bad_json"); }
        res = await api.suggestLayout(P, { ids: f.ids === undefined ? undefined : String(f.ids).split(",").map((x) => x.trim()).filter(Boolean), protect: protect as any, preview: !!f.preview, out: f.output, signal });
        break;
      }
      case "motion": res = await api.motion(P, { start: f.start, end: f.end, frames: num(f.frames, "--frames"), pad: num(f.pad, "--pad"), out: f.output, tileWidth: num(f["tile-width"], "--tile-width"), signal }); break;
      case "package": res = await api.packageProject(P, { out: need(pos[0], "DIR", "package DIR [--revision N] [--include-unused]", { file: true }), revision: num(f.revision, "--revision"), includeUnused: f["include-unused"], signal, progress }); break;
      case "export-timeline": case "handoff": case "export": res = await api.exportTimeline(P, { format: f.format, out: f.output, bake: f.bake, dryRun: f["dry-run"], signal, progress }); break;
      case "render": {
        if ((INTERCHANGE_NAMES as string[]).includes(f.format) || formatOfExt(INTERCHANGE_FORMATS, extname(f.output ?? ""))) { res = await api.exportTimeline(P, { format: f.format, out: f.output, signal }); break; }
        if ((SUB_NAMES as string[]).includes(f.format)) { res = await api.exportCaptions(P, { format: f.format, out: f.output, signal }); break; }
        res = await api.render(P, {
          out: f.output, start: f.start, end: f.end, scale: num(f.scale, "--scale"), quality: f.quality, draft: f.draft, sheet: !f["no-sheet"],
          workers: num(f.workers, "--workers"), fast: f.fast, codec: f.codec, alpha: f.alpha, subtitles: f.subtitles, signal,
          progress,
        });
        break;
      }
      case "undo": res = await api.undo(P, num(pos[0], "steps") ?? 1, based(true), who(), signal); break; // its revision is checked under the project lock: a project.json that cannot be read needs none
      case "redo": res = await api.redo(P, num(pos[0], "steps") ?? 1, based(true), who(), signal); break;
      case "ui": {
        const { startDashboard, startUi } = await import("./ui.ts");
        const port = num(f.port, "--port"), dir = pos[0] ?? P;
        // a folder with no project (in it or above it) gets the dashboard of the projects inside it; a project named by -p or $AGENTCUT_PROJECT that is not one stays no_project
        const browse = pos[0] !== undefined || (P === undefined && !process.env.AGENTCUT_PROJECT);
        const { server: _, ...r } = await startUi(dir, { port }).catch((e) => { if (e?.code === "no_project" && browse) return startDashboard(pos[0] ?? process.cwd(), { port }); throw e; });
        process.stdout.write(JSON.stringify({ ok: true, ...r }) + "\n"); // server keeps running; Ctrl-C to stop
        return;
      }
      case "history": res = api.history(P); break;
      case "words": res = await api.words(P, need(pos[0], "ID", "words ID"), signal); break;
      case "suggest-cuts": res = await api.suggestCuts(P, need(pos[0], "ID", "suggest-cuts ID"), { min_silence: num(f["min-silence"], "--min-silence"), keep_silence: num(f["keep-silence"], "--keep-silence"), fillers: list(f.fillers) }, signal); break;
      case "read-speech": res = api.speech(P, { asset: f.asset, query: f.query, from: num(f.from, "--from"), limit: num(f.limit, "--limit") }); break;
      case "suggest-zooms": res = await api.suggestZooms(P, need(pos[0], "ID", "suggest-zooms ID"), signal); break;
      case "probe": res = (await api.probe(need(pos[0], "FILE", "probe FILE", { file: true }))); break;
      case "import": {
        const paths = [need(pos[0], "PATH", "import PATH... (files or folders)", { file: true }), ...pos.slice(1)];
        const select = f.select === undefined ? undefined : String(f.select).split(",").map((s) => s.trim()).filter(Boolean);
        if (f.plan) { res = await api.importPlan(P, { paths, signal }); break; }
        res = await api.importFiles(P, { paths, select, copy: f.copy, revision: based(), author: who(), signal, progress });
        break;
      }
      case "beats": {
        const file = need(pos[0], "FILE", "beats FILE [--markers]", { file: true });
        const author = f.markers ? who() : undefined, revision = f.markers ? based() : undefined; // before the analysis: a refused author or a missing revision costs nothing
        res = await api.analyze.beats(file, signal);
        if (f.markers) { // what the write says, as apply says it (revision, errors/warnings, prepare_needed, history_dropped); duration stays the audio's
          const { ok: _ok, project: _project, dry_run: _dry, results: _results, duration: _duration, ...write } = await api.apply(P, res.beats.map((t: number, i: number) => ({ op: "add_marker", t, label: `beat ${i}` })), { author, revision });
          res = { ...res, ...write, markers_added: res.beats.length };
        }
        if (!f.full) res = api.cutBeats(res, 64);
        break;
      }
      case "scenes": res = await api.analyze.scenes(need(pos[0], "FILE", "scenes FILE", { file: true }), num(f.threshold, "--threshold"), signal); break;
      case "silence": res = await api.analyze.silence(need(pos[0], "FILE", "silence FILE", { file: true }), num(f["noise-db"], "--noise-db"), num(f["min-silence"], "--min-silence"), signal); break;
      case "loudness": res = await api.analyze.loudness(need(pos[0], "FILE", "loudness FILE", { file: true }), signal); break;
      case "transcribe": res = await api.analyze.transcribe(need(pos[0], "FILE", "transcribe FILE", { file: true }), f.language, f.model, f.start, f.end, signal); break;
      case "subject": { // cached in the project: -p / $AGENTCUT_PROJECT must name one (else no_project); with neither, the nearest project.json, else the user cache
        const file = need(pos[0], "FILE", "subject FILE", { file: true });
        let root: string | undefined;
        try { root = api.openProject(P).root; } catch (e: any) { if (e.code !== "no_project" || P || process.env.AGENTCUT_PROJECT) throw e; }
        res = await api.analyze.subject(file, num(f.fps, "--fps"), f["allow-download"], root, signal); break;
      }
      case "moments": {
        const sub = pos.shift() ?? "find";
        if (sub === "index") res = await api.moments.index(P, { assets: list(f.ids), words: f.words, subjects: f.subjects, signal, progress });
        else if (sub === "find") res = api.moments.find(P, { query: pos.join(" ") || undefined, tags: list(f.tags), asset: f.asset, limit: num(f.limit, "--limit"), includeExcluded: f["include-excluded"] });
        else return emit({ ok: false, error: { code: "usage", message: `unknown moments command '${sub}'`, hint: "moments index [--ids a,b] [--words] [--subjects] | moments find [words] [--tags face] [--asset ID] [--limit N] [--include-excluded]" } }, 2);
        break;
      }
      case "shorts": {
        const sub = pos.shift();
        if (sub === "suggest" && !pos.length) res = api.shorts.suggest(P, { asset: f.asset, min: num(f.min, "--min"), max: num(f.max, "--max"), limit: num(f.limit, "--limit") });
        else if (sub === "make" && !pos.length) {
          const form = "shorts make --picks JSON -o DIR";
          let picks: any;
          try { picks = JSON.parse(need(f.picks, "JSON", form, { file: true })); } catch (e) { if (e instanceof EditError) throw e; throw new EditError("--picks is a JSON list of {start, end, title?}", "bad_json"); }
          res = await api.shorts.make(P, { asset: f.asset, picks, out: need(f.output, "DIR", form, { file: true }), preset: f.preset, captions: f.captions, signal, progress });
        } else return emit({ ok: false, error: { code: "usage", message: `unknown shorts command '${[sub ?? "", ...pos].join(" ").trim()}'`, hint: "shorts suggest [--asset ID] [--min S] [--max S] [--limit N] | shorts make --picks JSON -o DIR" } }, 2);
        break;
      }
      case "prepare": {
        if (f.status) { res = await api.prepareStatus(P, signal); break; }
        res = await api.prepare(P, { allowDownload: f["allow-download"], author: who(), signal, progress });
        break;
      }
      case "cache": {
        const sub = pos.shift() ?? "info";
        if (sub === "info") res = await api.cache.info(P, signal);
        else if (sub === "prune") res = await api.cache.prune(P, { maxMb: num(f["max-mb"], "--max-mb"), olderThan: f["older-than"], area: f.area, dryRun: f["dry-run"], signal });
        else return emit({ ok: false, error: { code: "usage", message: `unknown cache command '${sub}'`, hint: "cache info | cache prune [--max-mb N] [--older-than 7d] [--area cache|previews|proxies|shared] [--dry-run]" } }, 2);
        break;
      }
      case "sounds": {
        const sub = pos.shift() ?? "list", dir = () => need(pos[0], "DIR", `sounds ${sub} DIR`);
        if (sub === "add") res = await api.sounds.add(dir());
        else if (sub === "remove") res = await api.sounds.remove(dir());
        else if (sub === "list") res = api.sounds.folders();
        else if (sub === "find") res = await api.sounds.find({ query: pos.join(" ") || undefined, kind: f.kind, brightness: f.brightness, clear_hit: f["clear-hit"], min_seconds: num(f["min-seconds"], "--min-seconds"), max_seconds: num(f["max-seconds"], "--max-seconds"), min_bpm: num(f["min-bpm"], "--min-bpm"), max_bpm: num(f["max-bpm"], "--max-bpm"), min_lufs: num(f["min-lufs"], "--min-lufs"), max_lufs: num(f["max-lufs"], "--max-lufs"), limit: num(f.limit, "--limit"), signal });
        else return emit({ ok: false, error: { code: "usage", message: `unknown sounds command '${sub}'`, hint: "sounds [list] | sounds add DIR | sounds remove DIR | sounds find [words] [--kind one_shot|loop|music|bed] [--max-seconds N] [--limit N]" } }, 2);
        break;
      }
      case "tts": res = await api.analyze.tts(pos[0], f.output, f.voice, num(f.rate, "--rate"), f.project, signal); break;
      case "voices": res = await api.voices(f.lang, signal); break;
      case "sfx": res = await api.soundEffect({ kind: need(pos[0], "KIND", "sfx KIND -o out.wav", { hint: "e.g. agentcut sfx whoosh -o whoosh.wav" }), duration: f.duration, variation: num(f.variation, "--variation"), pitch: num(f.pitch, "--pitch") }, f.output, f.project, signal); break;
      case "fonts": res = await api.fonts(pos[0] ?? ""); break;
      case "schema":
        if (pos.length > 1) return emit({ ok: false, error: { code: "usage", message: `schema takes one clip type, got ${pos.length}`, hint: "agentcut schema [TYPE]" } }, 2);
        res = api.schema(pos[0]); break;
      case "ops": res = api.opsDoc({ names: pos.length ? pos : undefined, search: f.search === undefined ? undefined : String(f.search) }); break;
      case "capabilities": case "caps": res = api.capabilities(); break;
      case "feedback": {
        const sub = pos.shift() ?? "summary";
        if (sub === "add") res = await api.feedback.add({ ...kv(pos), ...Object.fromEntries(["kind", "title", "details", "area", "severity", "suggestion"].filter((k) => f[k] !== undefined).map((k) => [k, f[k]])), source: "cli" }, signal);
        else if (sub === "list") res = api.feedback.list(f.status ?? "open", f.kind);
        else if (sub === "summary" || sub === "report") {
          if (f.md !== undefined || sub === "report") { const r = await api.feedback.report(typeof f.md === "string" ? f.md : undefined, num(f.days, "--days"), signal); if (r.markdown && !f.pretty) { console.log(r.markdown); return; } res = r; }
          else res = await api.feedback.summary(num(f.days, "--days"), num(f.limit, "--limit"), signal);
        } else if (sub === "resolve") res = await api.feedback.resolve(need(pos[0], "ID", "feedback resolve ID [--status wontfix]", { hint: "the note ids are in agentcut feedback list, e.g. agentcut feedback resolve fb001" }), f.status, f.note, signal);
        else return emit({ ok: false, error: { code: "usage", message: `unknown feedback command '${sub}'`, hint: "feedback add|list|summary|resolve" } }, 2);
        break;
      }
      default: return emit({ ok: false, error: { code: "usage", message: `unknown command '${cmd}'`, hint: "run `agentcut help`" } }, 2);
    }
    emit({ ok: true, ...res });
  } catch (e: any) {
    fail(e);
  }
}

const self = process.argv[1] ?? "";
if (/cli\.(ts|js)$/.test(self) || compiled(self) || /agentcut(\.exe)?$/.test(self)) main().catch(fail);
