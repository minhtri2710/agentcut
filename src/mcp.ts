#!/usr/bin/env node
// AgentCut MCP server (stdio). Tools mirror the CLI; preview tools return real images so the agent can SEE.
// Claude Code: claude mcp add agentcut -- agentcut-mcp
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, extname, join, resolve as presolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as api from "./api.ts";
import { BRIGHTNESS, SOUND_KINDS } from "./soundbank.ts";
import { PRUNE_AREAS } from "./cache.ts";
import { parseScope, type Scope, scopeText } from "./changes.ts";
import { GUIDE_TOPIC_NAMES, guideText } from "./docs.ts";
import { FEEDBACK_GUIDE, recordCall, SEVERITIES } from "./feedback.ts";
import { FEEDBACK_KINDS } from "./feedback-kinds.ts";
import { AUDIO_FORMATS, CODEC_NAMES, extsOf, GIF, IMAGE_MIME, INTERCHANGE_FORMATS, INTERCHANGE_NAMES, QUALITIES, STILL_FORMATS, SUB_FORMATS, SUB_NAMES, subtitlesDoc, videoFormatsDoc } from "./formats.ts";
import { JOBS_KEPT, JobRunner, type ManagedJob } from "./jobs.ts";
import type { DownloadProgress } from "./prepare.ts";
import { EditError, presetsDoc } from "./model.ts";
import { own } from "./own.ts";
import { installComplete } from "./proc.ts";
import { declaredAuthor, requireRevision } from "./project.ts";
import { removeLiveTemps } from "./safe-write.ts";
import { VERSION } from "./version.ts";

const INSTRUCTIONS = `AgentCut: JSON-timeline video editor with CapCut/Final Cut features. Read \`guide\` once. Loop:
create_project -> probe_media/analyze_* -> apply_ops (atomic; or apply_template) -> contact_sheet/preview_frame (LOOK) ->
render (draft first) -> fix with apply_ops/undo -> final render. Times are seconds; tracks[0] is the bottom layer.
apply_ops, undo and redo need \`revision\`: the revision you last read (project_info, or the previous result's \`revision\`; create_project returns 0).
After create_project/open_project the server remembers the project, so 'project' args are optional.
Help improve AgentCut: when something is slow, confusing, missing or broken, call report_feedback (one short call).`;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
/** Max image size view_image will base64-encode into stdio JSON-RPC (25 MiB). */
const MAX_VIEW_IMAGE_BYTES = 25 * 1024 * 1024;
/** tool calls accepted by active servers and not yet finished; shutdown answers them before it exits */
const calls = new Set<Promise<unknown>>();
/** active JobRunners owned by buildServer() instances, aborted on shutdown */
const runners = new Set<JobRunner>();
/** aborted by shutdown(): every tool call's signal follows it */
const stopCalls = new AbortController();
/** transport sends not yet taken by stdout */
const sends = new Set<Promise<void>>();

const text = (o: unknown): Content => ({ type: "text", text: typeof o === "string" ? o : JSON.stringify(o) });
const ok = (o: object) => ({ content: [text({ ok: true, ...o })] });
function fail(e: any) {
  const error = e instanceof EditError ? e.toJSON() : { code: "internal", message: `${e?.name}: ${e?.message}`, hint: "this is an AgentCut bug: it was logged; please also call report_feedback(kind='bug') with what you were doing", ...(process.env.AGENTCUT_DEBUG ? { trace: e?.stack } : {}) };
  return { content: [text({ ok: false, error })], isError: true };
}
/** Resolve deepest existing ancestor via realpathSync so containment checks work for both existing and not-yet-created paths.
 *  A link that exists but does not resolve (dangling) is refused: what it would lead to is not known. */
function canonicalPath(p: string): string {
  const abs = presolve(p), rest: string[] = [];
  for (let d = abs; ; d = dirname(d)) {
    try { return join(realpathSync.native(d), ...rest); }
    catch (e: any) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw new EditError(`cannot inspect ${d}: ${e.code ?? e.message}`, "unsafe_path");
      if (lstatSync(d, { throwIfNoEntry: false })) throw new EditError(`${d} is a link that leads nowhere`, "unsafe_path", "pass a path without dangling links");
      if (dirname(d) === d) return abs;
      rest.unshift(basename(d));
    }
  }
}
// the signal is the call's own (see registerTool in buildServer); `extra` is typed optional only because the SDK calls a tool without an inputSchema with one argument
const wrap = <A>(f: (a: A, signal: AbortSignal) => any) => async (a: A, extra?: { signal: AbortSignal }) => { try { return ok(await f(a, extra!.signal)); } catch (e) { return fail(e); } };
const image = (path: string): Content => ({ type: "image", data: readFileSync(path).toString("base64"), mimeType: own(IMAGE_MIME, extname(path).toLowerCase()) ?? "image/png" });
/** A batch sent for review (the editor's POST /api/chat/proposal): the reply comes when the person approved it (the apply's result) or rejected it,
 *  or the proposal expired; the call waits without holding the project. Anything but the editor's answer fails closed: nothing is applied here. */
async function propose(review: { url: string; token: string }, body: Record<string, unknown>, signal: AbortSignal) {
  // node:http, not fetch: a person may take minutes, and fetch gives up on an answer after 300 s (bun, undici)
  const answer = await new Promise<{ status: number; text: string }>((ok, no) => {
    const rq = request(review.url, { method: "POST", agent: false, headers: { "content-type": "application/json" }, signal }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (c) => { text += c; }).on("end", () => ok({ status: res.statusCode ?? 0, text })).on("error", no);
    });
    rq.on("error", no);
    rq.end(JSON.stringify({ ...body, token: review.token }));
  }).catch((e: any) => {
    signal.throwIfAborted();
    throw new EditError(`the editor that reviews this chat's edits cannot be reached: ${e?.message ?? e}`, "review_unavailable", "nothing was changed: the editor's server stopped");
  });
  let j: any = null;
  try { j = JSON.parse(answer.text); } catch { /* below: not the editor's answer */ }
  if (j?.ok === true) { const { ok: _, ...r } = j; return r; }
  const { code, message, hint, path, ...rest } = j?.error ?? {};
  throw new EditError(message ?? `the editor answered ${answer.status}`, code ?? "review_unavailable", hint ?? "nothing was changed", path, rest);
}
/** view_image serves picture files only, within MAX_VIEW_IMAGE_BYTES (inside lockedRoot when locked: TOOL_POLICY). */
function viewable(path: string) {
  if (!own(IMAGE_MIME, extname(path).toLowerCase())) throw new EditError(`not an image file: ${path}`, "bad_request", `view_image shows ${Object.keys(IMAGE_MIME).join(", ")} files`);
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new EditError(`no image file at ${path}`, "not_found", "pass the path of a file that exists, e.g. a render's contact_sheet");
  if (st.size > MAX_VIEW_IMAGE_BYTES) throw new EditError(`image file is too large (${(st.size / (1 << 20)).toFixed(1)} MB; limit ${MAX_VIEW_IMAGE_BYTES / (1 << 20)} MB)`, "bad_request", "resize the image or use preview_frame / contact_sheet with a smaller scale");
  return path;
}
function checkInside(lockedRoot: string, target: string, what: string) {
  // the tools use the path as given, where the OS follows a link before a later ".."; canonicalPath drops ".." first, so it would check another path
  if (target.split(/[\\/]/).includes("..")) throw new EditError(`${what} '${target}' contains '..'`, "forbidden", "this MCP session is locked to the open project: pass the path without '..' segments");
  const c = canonicalPath(target);
  if (c !== lockedRoot && !c.startsWith(lockedRoot + sep))
    throw new EditError(`${what} '${target}' is outside the locked project ${lockedRoot}`, "forbidden", "this MCP session is locked to the open project: use a path inside the project folder");
}
/** What each tool may do, checked before its handler runs (buildServer's registerTool); a tool without an entry, or an entry without a tool, stops the server from starting.
 *  effect: read (answers; caches, the feedback store and analyses only), preview (pictures in the project's previews/), edit (the timeline), write (a file at a path
 *  the caller names, a download or a deletion: the person's to start in review mode), session (which project is open).
 *  paths: the arguments (a path or a list of paths) that must be inside the project when the session is locked; media read by probe_media, analyze_*, transcribe
 *  and apply_ops may live anywhere. review / scope: refused (forbidden) in review mode / under a chat scope, always (true) or for the call the function names.
 *  unlocked: refused in a locked session. apply_ops and propose_alternatives are their own review and scope gate (a proposal; api.apply checks the scope). */
type Policy = { effect: "read" | "preview" | "edit" | "write" | "session"; paths?: string[]; review?: true | ((a: any) => boolean); scope?: true | ((a: any) => boolean); unlocked?: true };
const TOOL_POLICY: Record<string, Policy> = {
  guide: { effect: "read" }, capabilities: { effect: "read" }, ops_reference: { effect: "read" }, timeline_schema: { effect: "read" },
  create_project: { effect: "session", unlocked: true }, open_project: { effect: "session", unlocked: true },
  project_info: { effect: "read" }, validate: { effect: "read" }, review: { effect: "preview" }, find_moments: { effect: "read" }, suggest_shorts: { effect: "read" },
  apply_ops: { effect: "edit" }, propose_alternatives: { effect: "edit" },
  undo: { effect: "edit", review: true, scope: true }, redo: { effect: "edit", review: true, scope: true },
  prepare: { effect: "edit", review: (a) => !a.status_only, scope: (a) => !a.status_only },
  import_files: { effect: "edit", paths: ["paths"], review: (a) => !a.plan_only, scope: (a) => !a.plan_only },
  preview_frame: { effect: "preview" }, scopes: { effect: "preview" }, contact_sheet: { effect: "preview" }, motion_strip: { effect: "preview" },
  audio_check: { effect: "preview", paths: ["source"] },
  // its pictures go to previews/ as preview_frame's; a folder the caller names is a write
  suggest_layout: { effect: "preview", paths: ["out"], review: (a) => !!a.preview && a.out !== undefined },
  index_moments: { effect: "read" },
  make_shorts: { effect: "write", paths: ["output"], review: true, scope: true },
  render: { effect: "write", paths: ["output"], review: true }, package_project: { effect: "write", paths: ["output"], review: true },
  export_timeline: { effect: "write", paths: ["output"], review: true }, export_captions: { effect: "write", paths: ["output"], review: true },
  tts: { effect: "write", paths: ["output"], review: true },
  cache: { effect: "write", review: (a) => a.action === "prune" && !a.dry_run },
  render_status: { effect: "read" }, cancel_job: { effect: "read" },
  view_image: { effect: "read", paths: ["path"] },
  probe_media: { effect: "read" }, analyze_beats: { effect: "read" }, analyze_scenes: { effect: "read" }, analyze_silence: { effect: "read" }, measure_loudness: { effect: "read" },
  transcribe: { effect: "read" }, clip_words: { effect: "read" }, read_speech: { effect: "read" }, suggest_cuts: { effect: "read" }, suggest_zooms: { effect: "read" }, analyze_subject: { effect: "read", review: (a) => !!a.allow_download }, // the face model download is the person's
  list_fonts: { effect: "read" }, list_voices: { effect: "read" },
  // naming a folder opens its files to every project's sessions: the person's to do, and never a chat locked to one project
  find_sounds: { effect: "read" }, sound_folders: { effect: "write", review: true, unlocked: true },
  report_feedback: { effect: "read" }, feedback_summary: { effect: "read" }, resolve_feedback: { effect: "read" },
};
for (const [name, p] of Object.entries(TOOL_POLICY))
  if (p.effect === "write" && !p.review) throw new Error(`tool policy: ${name} writes, so review mode must refuse it (review)`);

// tool-schema bounds for the arguments that size a render or a sheet (api.sheet itself caps `every` at 64 frames)
const SCALE = z.number().gt(0).max(4);
const TIME = z.number().finite().min(0);

export function buildServer() {
  const state: { project?: string } = { project: process.env.AGENTCUT_PROJECT };
  const locked = process.env.AGENTCUT_LOCK_PROJECT === "1";
  // a lock without a project must not start an unlocked server
  if (locked && !state.project) throw new EditError("AGENTCUT_LOCK_PROJECT=1 needs AGENTCUT_PROJECT", "usage", "set AGENTCUT_PROJECT to the project folder the session is locked to");
  const lockedRoot = locked ? canonicalPath(state.project!) : null;
  // the UI chat's review mode: this session's edits are proposals that the editor applies only when the person approves them (ui.ts startChat)
  const review = process.env.AGENTCUT_REVIEW_URL ? { url: process.env.AGENTCUT_REVIEW_URL, token: process.env.AGENTCUT_REVIEW_TOKEN ?? "" } : null;
  if (review && !lockedRoot) throw new EditError("AGENTCUT_REVIEW_URL needs AGENTCUT_LOCK_PROJECT=1", "usage", "review mode is for a session locked to the editor's project");
  // the UI chat's limits for this run (ui.ts startChat): every batch is checked against them (api.ts apply), and the writes that bypass a batch are refused
  let scope: Scope | undefined;
  try { scope = parseScope(process.env.AGENTCUT_SCOPE ? JSON.parse(process.env.AGENTCUT_SCOPE) : undefined); }
  catch (e: any) { throw new EditError(`AGENTCUT_SCOPE is not a scope: ${e?.message ?? e}`, "usage", "it is set by the editor's chat"); }
  if (scope && !lockedRoot) throw new EditError("AGENTCUT_SCOPE needs AGENTCUT_LOCK_PROJECT=1", "usage", "a scope is for a session locked to the editor's project");
  const scoped = (tool: string) => {
    if (scope) throw new EditError(`${tool} is not available while this chat's edits are limited (${scopeText(scope)})`, "forbidden", "edit with apply_ops inside the limits, or ask the person to run it");
  };
  const reviewed = (tool: string) => {
    if (review) throw new EditError(`${tool} is not available while the person reviews this chat's edits`, "forbidden", "edits go through apply_ops as proposals the person approves or rejects in the editor (a batch that reverses an edit undoes it); files, downloads and cache pruning are the person's to start: say what they should run");
  };
  const runner = new JobRunner();
  runners.add(runner);
  if (stopping) runner.abortAll();
  const requireUnlocked = (tool: string) => {
    if (lockedRoot) throw new EditError(`${tool} is disabled while this MCP session is locked to ${lockedRoot}`, "forbidden", "edit the open project directly");
  };
  const proj = (p?: string) => {
    if (lockedRoot) {
      if (p && canonicalPath(p) !== lockedRoot) throw new EditError(`this MCP session is locked to ${lockedRoot}`, "forbidden", "omit 'project' or pass the open project folder");
      return lockedRoot;
    }
    if (p) return p; // only create_project / open_project change the remembered project
    if (state.project) return state.project;
    throw new EditError("no project selected", "no_project", "call create_project or open_project first, or pass project=<folder>");
  };
  /** the checks TOOL_POLICY names for this call; throws forbidden */
  const enforce = (name: string, a: Record<string, unknown>) => {
    const p = own(TOOL_POLICY, name)!, when = (r: true | ((a: any) => boolean) | undefined) => r === true || (!!r && r(a));
    if (p.unlocked) requireUnlocked(name);
    if (lockedRoot) for (const k of p.paths ?? []) for (const v of ([] as unknown[]).concat(a[k] ?? [])) if (typeof v === "string") checkInside(lockedRoot, v, `${name} ${k}`);
    if (when(p.review)) reviewed(name);
    if (when(p.scope)) scoped(name);
  };
  const s = new McpServer({ name: "agentcut", version: VERSION }, { instructions: INSTRUCTIONS });
  // every tool call is timed and its outcome logged for the feedback summary (errors, guessed names, slow calls);
  // it is also tracked in `calls` until it settles, so shutdown can answer it before exiting;
  // each handler gets one signal (extra.signal, replaced) that aborts when the client cancels the call or the server shuts down
  const register = s.registerTool.bind(s), registered = new Set<string>();
  (s as any).registerTool = (name: string, cfg: any, handler: any) => {
    if (!own(TOOL_POLICY, name)) throw new Error(`tool ${name} has no entry in TOOL_POLICY (src/mcp.ts): say what it may write and which checks apply`);
    registered.add(name);
    return (register as any)(name, cfg, (...args: any[]) => {
      const a = args[0], extra = args[args.length - 1]; // a tool without an inputSchema is called with (extra) alone
      const ctl = new AbortController();
      const relays: [AbortSignal, () => void][] = [
        [extra.signal, () => ctl.abort(new EditError("the call was cancelled", "aborted"))],
        [stopCalls.signal, () => ctl.abort(stopCalls.signal.reason)],
      ];
      for (const [sig, fn] of relays) sig.aborted ? fn() : sig.addEventListener("abort", fn, { once: true });
      const p = (async () => {
        const t0 = performance.now();
        let r;
        try {
          try { enforce(name, args.length > 1 ? a : {}); } catch (e) { r = fail(e); }
          r ??= await handler(a, { ...extra, signal: ctl.signal });
        } finally { for (const [sig, fn] of relays) sig.removeEventListener("abort", fn); }
        let res: any = r?.isError ? { ok: false, error: { code: "internal", message: "the tool replied with an error that is not JSON" } } : { ok: true };
        try { const t = r?.content?.find((c: any) => c.type === "text")?.text; if (t?.startsWith("{")) res = JSON.parse(t); } catch { /* not JSON */ }
        if (res?.job_id) res = { ok: true }; // a reply that describes a job is a read; the job's own failure is logged once, where the job ends (startJob)
        recordCall("mcp", name, performance.now() - t0, res, name === "apply_ops" ? { ops: (a?.ops ?? []).map((o: any) => o?.op) } : {});
        return r;
      })();
      calls.add(p);
      p.then(() => calls.delete(p), () => calls.delete(p));
      return p;
    });
  };
  // the history author is the name the client declared when it connected; a client cannot change it, so a missing or refused one is recorded as "mcp", not an error
  const who = () => { try { return declaredAuthor(s.server.getClientVersion()?.name); } catch { return "mcp"; } };
  const P = z.string().optional().describe("project folder (optional after create/open)");
  const REV = z.number().int().optional().describe("REQUIRED (missing_revision without it; apply_ops may leave it out only with dry_run): the revision you last read, from project_info or the previous result's revision (create_project returns 0). If anyone saved since, the call fails with code 'conflict' naming who changed what, and changes nothing. undo needs none only while project.json is damaged");

  s.registerTool("guide", {
    description: `Read first: how AgentCut works (mental model, templates, workflow, core ops). Pass topic (${GUIDE_TOPIC_NAMES.join(" | ")} | all) for detailed rules on a specific area.`,
    inputSchema: { topic: z.string().optional().describe(`optional topic: ${GUIDE_TOPIC_NAMES.join(", ")}, or all`) },
  }, async (a) => {
    const body = guideText(a?.topic);
    if (body === null) return fail(new EditError(`unknown guide topic '${a?.topic}'`, "bad_value", `topics: ${GUIDE_TOPIC_NAMES.join(", ")}, all`));
    return { content: [text(body)] };
  });
  s.registerTool("capabilities", { description: "Every clip type, transition, animation, motion, effect, filter/look, mask, text & caption preset, template, canvas preset and op name. `engines` says which transcription, TTS and vision engines are usable now." },
    wrap(() => api.capabilities()));
  s.registerTool("ops_reference", {
    description: "Edit ops accepted by apply_ops, with arguments. All of them is about 28 KB: pass names or search for the ones you need.",
    inputSchema: z.strictObject({ names: z.array(z.string()).optional().describe("exact op names: only these"), search: z.string().optional().describe("words: the best matching ops in full, other matches by name") }),
  }, wrap((a) => api.opsDoc(a)));
  s.registerTool("timeline_schema", {
    description: "The timeline JSON format (fields per clip type, units, enums).",
    inputSchema: z.strictObject({ type: z.string().optional().describe("a clip type: only what it needs") }),
  }, wrap((a) => api.schema(a.type)));

  s.registerTool("create_project", {
    description: `Create a project folder and make it current; it starts at revision 0, which the result returns (your first apply_ops passes it). preset: ${presetsDoc()}.`,
    inputSchema: { path: z.string(), preset: z.string().default("reels"), width: z.number().int().optional(), height: z.number().int().optional(), fps: z.number().optional(), name: z.string().optional() },
  }, wrap((a) => { const r = api.create(a.path, { preset: a.preset, width: a.width, height: a.height, fps: a.fps, name: a.name }); state.project = r.project; return r; }));
  s.registerTool("open_project", { description: "Select an existing project folder and return its summary.", inputSchema: { path: z.string() } },
    wrap(async (a) => { const r = await api.info(a.path); state.project = r.project; return r; })); // a failed open keeps the remembered project
  s.registerTool("project_info", { description: "Compact text summary of the timeline (tracks bottom->top, clip ids/times) + validation counts. include_json returns the full JSON.", inputSchema: { project: P, include_json: z.boolean().default(false) } },
    wrap((a) => api.info(proj(a.project), a.include_json ? "both" : "summary")));
  const WHY = z.string().optional().describe("Why this batch is made (one line, up to 500 characters): kept beside the edit in the undo history and shown with it to the person and to other agents. apply_direction and apply_template record their own when you give none; say why for any other edit that is not obvious from its ops.");
  const ONLY = z.array(z.string()).optional().describe("The ids of the existing clips this batch may change; [] = only add. Give it whenever the request is about particular clips. A batch that edits, removes, moves or reorders any other clip, or changes settings, an existing track or a marker, is refused (out_of_scope) and nothing is saved; clips that only shift or follow the edit are fine, as are new clips. Omit it only when the request is about the whole video, settings, tracks or markers.");
  s.registerTool("apply_ops", {
    description: `Apply a batch of edit ops atomically. Each op is {op, ...args}. Ops: ${api.capabilities().ops.join(", ")} (args: ops_reference names). A batch that would add validation errors is rejected with issues+hints. A batch that would delete a large part of the timeline (3+ clips making half of the clips or of their seconds) is refused (large_delete): allow_large_delete or only applies it, when the person asked. Needs revision (the one you last read: project_info, or the previous result's revision; one write at a time, a parallel second write conflicts). Returns the new revision, new clip ids and the project root it changed (project). The batch is recorded in the undo history under the name your client declared when it connected.`,
    inputSchema: { ops: z.array(z.record(z.string(), z.any())), project: P, dry_run: z.boolean().default(false), allow_invalid: z.boolean().default(false), allow_large_delete: z.boolean().default(false).describe("Apply a batch that deletes a large part of the timeline (else large_delete). Only when the person asked for that deletion."),
      revision: REV, why: WHY, only: ONLY },
  }, wrap((a, signal) => review && !a.dry_run
    ? propose(review, { ops: a.ops, project: proj(a.project), revision: a.revision, allow_invalid: a.allow_invalid, author: who(), why: a.why, only: a.only }, signal)
    : api.apply(proj(a.project), a.ops, { dryRun: a.dry_run, allowInvalid: a.allow_invalid, revision: a.revision, author: who(), why: a.why, signal, scope, only: a.only, allowLargeDelete: a.allow_large_delete || !!review })));
  s.registerTool("propose_alternatives", {
    description: "Review mode only (the UI chat with Review on): offer 2 to 4 labelled batches on the same revision instead of one. The person sees each one's change, validation and pictures side by side, can watch and hear each whole version as a preview video with its length, loudness and checks, chooses one, and only that one applies (one undo step); the others are dropped. Returns the applied result with chosen {alternative, label}, or fails as rejected/expired/conflict. Each batch is checked first (invalid or out_of_scope fails the call, naming the alternative).",
    inputSchema: { alternatives: z.array(z.object({ label: z.string(), ops: z.array(z.record(z.string(), z.any())) })), project: P, allow_invalid: z.boolean().default(false), revision: REV, why: WHY, only: ONLY },
  }, wrap((a, signal) => {
    if (!review) throw new EditError("propose_alternatives is for the editor's review mode, where a person chooses", "forbidden", "apply one batch with apply_ops, or ask the person to turn Review on in the chat panel");
    return propose(review, { alternatives: a.alternatives, project: proj(a.project), revision: a.revision, allow_invalid: a.allow_invalid, author: who(), why: a.why, only: a.only }, signal);
  }));
  s.registerTool("validate", { description: "Check the timeline: issues with level, JSON path, message, hint.", inputSchema: { project: P } }, wrap((a) => api.validate(proj(a.project))));
  s.registerTool("undo", { description: "Undo the last N edit batches (steps: a whole number >= 1; fewer are undone when the history holds fewer: result.requested and result.done say how many). result.undone lists {label, author, movedBy} for each batch: author made the edit, movedBy is your client's name (who undid it).", inputSchema: { steps: z.number().default(1), project: P, revision: REV } }, wrap((a, signal) => api.undo(proj(a.project), a.steps, a.revision, who(), signal)));
  s.registerTool("redo", { description: "Redo N undone batches (steps: a whole number >= 1; fewer are redone when fewer are available: result.requested and result.done say how many). result.redone lists {label, author, movedBy} for each batch: author made the edit, movedBy is your client's name (who redid it).", inputSchema: { steps: z.number().default(1), project: P, revision: REV } }, wrap((a, signal) => api.redo(proj(a.project), a.steps, a.revision, who(), signal)));

  s.registerTool("preview_frame", {
    description: "Render ONE frame at time t (seconds) and return it as an image. guides=true overlays safe areas (red = social UI zones on 9:16). region=[x,y,w,h] (canvas px or \"N%\") returns only that part from full-scale pixels, to read small text, edges or logos: enlarged by a whole number (zoom, nearest neighbour, up to 8x); a pixel (i,j) of the image is canvas px (x+i/zoom, y+j/zoom).",
    inputSchema: { t: z.number(), project: P, scale: SCALE.optional().describe("default 0.4; not with region"), region: z.array(z.union([z.number(), z.string()])).optional(), guides: z.boolean().default(false) },
  }, async (a, { signal }) => { try { const r = await api.frame(proj(a.project), a.t, { scale: a.scale ?? (a.region ? undefined : 0.4), region: a.region, guides: a.guides, signal }); return { content: [image(r.image), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });
  s.registerTool("scopes", {
    description: "Colour scopes of the frame at t: image (frame | luma waveform / vectorscope | RGB histogram) + stats (luma 0..1 min/p10/avg/p90/max, saturation_avg, cast u/v: 0 = neutral, +u blue, +v red). Use to judge exposure and colour objectively before/after a color grade.",
    inputSchema: { t: z.number(), project: P },
  }, async (a, { signal }) => { try { const r = await api.scopes(proj(a.project), a.t, { signal }); return { content: [image(r.image), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });
  s.registerTool("contact_sheet", {
    description: "Timestamped frames (no full render). Default: hook, main shots, stable text/captions and transitions sampled near their midpoint, up to 64. Check tiles (t, clips, reason) and uncovered (id, reason). Or times=[...], every=1 or count=12 for evenly spaced midpoints.",
    inputSchema: z.strictObject({ project: P, times: z.array(TIME).min(1).max(64).optional(), every: z.number().gt(0).optional(), count: z.number().int().min(1).max(64).optional(), cols: z.number().int().optional(), guides: z.boolean().default(false) }),
  }, async (a, { signal }) => { try { const r = await api.sheet(proj(a.project), { times: a.times, every: a.every, count: a.count, cols: a.cols, guides: a.guides, tileWidth: 300, signal }); return { content: [image(r.image), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });
  s.registerTool("audio_check", {
    description: "SEE the sound: image of each audible track's waveform + the rendered mix (time ruler, clip boundaries, main-track cuts, markers; spectrogram=true adds one) and findings with times: clipping/overs, true peak, long silences, audio cut off at clip ends without a fade, music not ducked under voice, mono_loss (stereo only: a track or the mix loses 8+ dB when summed to mono, as phones play it; surround is not measured). source=<file> inspects a media file instead.",
    inputSchema: { project: P, source: z.string().optional(), spectrogram: z.boolean().default(false), start: z.number().optional(), end: z.number().optional(), min_silence: z.number().optional() },
  }, async (a, { signal }) => { try { const r = await api.audioCheck(a.source ? undefined : proj(a.project), { source: a.source, spectrogram: a.spectrogram, start: a.start, end: a.end, minSilence: a.min_silence, signal }); return { content: [image(r.image), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });
  s.registerTool("motion_strip", {
    description: "Judge transitions/animations: rows of `frames` consecutive timestamped frames. Default one row per transition (with pad s either side); start/end inspect any range instead (e.g. a text's enter animation).",
    inputSchema: { project: P, start: z.number().optional(), end: z.number().optional(), frames: z.number().int().optional(), pad: z.number().optional() },
  }, async (a, { signal }) => { try { const r = await api.motion(proj(a.project), { start: a.start, end: a.end, frames: a.frames, pad: a.pad, signal }); return { content: [...r.images.map(image), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });
  s.registerTool("review", {
    description: "Editorial lint before rendering: findings with times for text outside the safe area / under 9:16 app UI, text too short to read (chars/s), shots too short/long, cuts off the beat (beats='music' analyses music tracks, or a list of seconds; default: markers named 'beat*'), black frames, text or captions covering a face (text_over_face; read from a cached subject analysis: analyze_subject or auto_reframe; checked.faces lists the clips it could not check), plus validation warnings (e.g. clips past their media). Editorial findings (repetitive_shot, pacing_monotone, continuity_light, text_unreadable, original_sound_muted) are read from the cached moment catalog (index_moments first; nothing is decoded) and carry confidence, basis (measure and threshold), limits (what the measure cannot tell) and fix.ops to apply with apply_ops at the revision reviewed: measurements to look at, not a verdict of taste. Clips with loop=true that play past their source are checked for a jump, a dip or a click where they start over (loop_* findings). loop=true also checks where the finished video starts over (for platforms that replay it): loop_points carries what was measured and returns the last and first frames side by side. Fix, then run again.",
    inputSchema: { project: P, beats: z.union([z.literal("music"), z.array(z.number())]).optional(), min_shot: z.number().optional(), max_shot: z.number().optional(), cps: z.number().optional(), black_frames: z.boolean().optional(), loop: z.boolean().optional() },
  }, async (a, { signal }) => { try { const r = await api.review(proj(a.project), { beats: a.beats, minShot: a.min_shot, maxShot: a.max_shot, cps: a.cps, black: a.black_frames, loop: a.loop, signal }); return { content: [...("loop_points" in r ? r.loop_points! : []).flatMap((x) => (x.image ? [image(x.image)] : [])), text({ ok: true, ...r })] }; } catch (e) { return fail(e); } });

  s.registerTool("suggest_layout", {
    description: "Where each text/captions clip can sit (vertical or landscape): clear of the subject read from cached subject analyses (analyze_subject / auto_reframe first; nothing is computed here; a face box from a human-face detector, which may miss or misfire on an animal, else the most salient point), of protected regions and app UI, readable on the picture (WCAG contrast of the fill, unless it has its own box or outline), one place per clip (never per frame; a small gain never moves a text). Writes nothing: returns per clip status ok|move|no_fit|skipped with reason, notes on uncertainty and what was not checked, and ops, the update_clip batch to apply_ops (one undo step) at the returned revision. preview=true writes before|after pictures of each move.",
    inputSchema: { project: P, ids: z.array(z.string()).optional(), protect: z.array(z.object({ region: z.array(z.number().min(0).max(1)).length(4), start: z.number().optional(), end: z.number().optional() }).strict()).optional(), preview: z.boolean().default(false), out: z.string().optional() },
  }, wrap((a, signal) => api.suggestLayout(proj(a.project), { ids: a.ids, protect: a.protect as any, preview: a.preview, out: a.out, signal })));

  const noJob = (id: string) => ({ content: [text({ ok: false, error: new EditError(`no job ${id}`, "not_found", `jobs live in the server process: they are lost when it restarts, and only the newest ${JOBS_KEPT} finished ones are kept; a finished render's output file stays where it was written; re-run prepare (cached, idempotent) or render`).toJSON() })], isError: true });
  /** a job's state as the tool reply; `ok` is false for a job that failed or was cancelled unless the caller asked for the cancel */
  const jobReply = (m: ManagedJob, isOk = m.record.status === "done" || m.record.status === "running") => {
    const { id, ...pub } = m.record;
    return { content: [text({ ok: isOk, job_id: id, ...pub, elapsed: +(((m.record.finished ?? Date.now()) - m.record.started) / 1000).toFixed(1), ...(m.record.status === "running" ? { hint: `still running; call render_status(job_id='${id}') or cancel_job` } : {}) })], ...(isOk ? {} : { isError: true }) };
  };
  /** `callSignal`: the call that started the job; it stops the job only while this call waits, and a job that is still running when the wait ends runs on without it */
  const waitJob = async (id: string, secs: number, callSignal?: AbortSignal) => {
    const m = runner.get(id);
    if (!m) return noJob(id);
    const stop = () => runner.cancel(id, "the call that started the job was cancelled");
    if (callSignal?.aborted) stop(); else callSignal?.addEventListener("abort", stop, { once: true });
    try {
      const until = Date.now() + secs * 1000;
      while (m.record.status === "running" && Date.now() < until) await Promise.race([m.promise, new Promise((r) => setTimeout(r, 300))]); // wakes when the job settles
    } finally { callSignal?.removeEventListener("abort", stop); }
    return jobReply(m);
  };
  /** background job (render, prepare): progress 0..1, polled with render_status; `ctl` aborts it (cancel_job, shutdown) */
  const startJob = (kind: string, project: string, run: (progress: (d: number, n: number, download?: DownloadProgress) => void, signal: AbortSignal) => Promise<unknown>) =>
    runner.start({
      kind, extra: { project }, run,
      onError: (j) => {
        if (j.status === "failed" && j.error?.code !== "aborted") recordCall("mcp", kind, Date.now() - j.started, { ok: false, error: j.error }, {}, "job");
      },
    }).record.id;
  s.registerTool("render", {
    description: `Export by extension: ${videoFormatsDoc()}, ${GIF}, or audio only (${Object.keys(AUDIO_FORMATS).join("/")}), or one still frame at start as ${STILL_FORMATS.join("/")} (alpha kept with a transparent background; webp lossless at quality=high; no end, sheet or loudness). draft=true: half size + hardware encode (fast check). start/end render a section. Waits up to wait_seconds, else returns job_id for render_status. Result includes has_audio, contact_sheet (a file in previews/), its tiles and uncovered, loudness and qa (the written file against what was asked: missing_audio, size/fps/duration mismatch, frozen_picture while a video clip plays) - check them. A timeline with no audible clip gets no audio track: has_audio false, a warning, no loudness. For a Final Cut / Resolve project file use export_timeline. Keep wait_seconds below your client's request timeout: cancelling the call while it waits stops the render; once job_id is returned the render runs on, and cancel_job stops it.`,
    inputSchema: { project: P, output: z.string().optional(), start: z.number().optional(), end: z.number().optional(), draft: z.boolean().default(false), quality: z.enum(QUALITIES).optional(), scale: SCALE.optional(), fast: z.boolean().optional().describe("hardware encode (default: on for draft, off otherwise)"), codec: z.enum(CODEC_NAMES).optional(), alpha: z.boolean().optional().describe("keep transparency (default: on when background is transparent and the codec supports it)"), subtitles: z.boolean().default(false).describe(`also embed the captions clips as a soft subtitle track (${subtitlesDoc()})`), wait_seconds: z.number().default(55) },
  }, async (a, { signal }) => {
    let project: string, output: string | undefined;
    try { project = proj(a.project); output = a.output; } catch (e) { return fail(e); }
    const id = startJob("render", project, (progress, signal) => api.render(project, { out: output, start: a.start, end: a.end, draft: a.draft, quality: a.quality, scale: a.scale, fast: a.fast, codec: a.codec, alpha: a.alpha, subtitles: a.subtitles, progress, signal }));
    return waitJob(id, a.wait_seconds, signal);
  });
  s.registerTool("prepare", {
    description: "Compute what remove_background / auto_reframe / track_to / pin_to / separate_audio / smooth_slow_motion need (alpha mattes, subject and object tracks, voice/music stems, in-between frames; slow, seconds per clip, about a minute or more per minute of sound for separate_audio model=roformer) as a background job, then apply the pending vision requests. Those ops only record the request; preview and video render fail with code not_prepared until prepare is done (audio-only renders and audio_check need only the stems). Waits up to wait_seconds (keep it below your client's request timeout: cancelling the call while it waits stops the job; once job_id is returned the job runs on, and cancel_job stops it), else returns job_id for render_status. status_only=true lists what is missing without computing (models_to_download: matte models, the face model, 0.23 MB, and the two stem models, 39 MB each, not cached yet). A model (sizes in capabilities.matte_models and engines.vision.face_model) is downloaded only with allow_download=true; without it an uncached model fails with code model_not_cached.",
    inputSchema: { project: P, status_only: z.boolean().default(false), allow_download: z.boolean().default(false), wait_seconds: z.number().default(30) },
  }, async (a, { signal }) => {
    let project: string;
    try { project = proj(a.project); if (a.status_only) return ok(await api.prepareStatus(project, signal)); } catch (e) { return fail(e); }
    const author = who();
    return waitJob(startJob("prepare", project, (progress, signal) => api.prepare(project, { progress, signal, allowDownload: a.allow_download, author })), a.wait_seconds, signal);
  });
  s.registerTool("import_files", {
    description: "Import many files at once: files and folders (paths). plan_only=true lists every file and what would happen to it (new, in_project, duplicate, unsupported or failed, with the reason) and writes nothing. Otherwise the new files (or select: names from the plan) are probed and imported as one batch (one undo step; needs revision); a file that fails is reported and left out. Runs as a job like render (render_status, cancel_job); copy=true copies the files into media/.",
    inputSchema: z.strictObject({ project: P, paths: z.array(z.string()), plan_only: z.boolean().default(false), select: z.array(z.string()).optional(), copy: z.boolean().default(false),
      revision: REV, wait_seconds: z.number().default(30) }),
  }, async (a, { signal }) => {
    let project: string;
    try {
      project = proj(a.project);
      if (a.plan_only) return ok(await api.importPlan(project, { paths: a.paths, signal }));
      requireRevision(a.revision); // before the job starts: a call with no revision does nothing
    } catch (e) { return fail(e); }
    const author = who();
    return waitJob(startJob("import", project, (progress, signal) => api.importFiles(project, { paths: a.paths, select: a.select, copy: a.copy, revision: a.revision, author, signal, progress })), a.wait_seconds, signal);
  });
  s.registerTool("package_project", {
    description: "A portable copy of the project: a NEW folder (output; outside the project, or under its renders/) holding the current timeline and every file it uses (media, font, subtitle and LUT files, fonts/, cached mattes, stems and smooth slow motion frames) under relative paths, so it opens, plays, renders and edits on another machine with the originals gone. The current state only: revision 0, no undo history. The original is only read. Assets no clip uses are left out unless include_unused. Result: files, bytes, shared (the same bytes named twice, copied once), omitted [{kind, name, reason}] (missing files are named, never skipped silently), warnings, pending, system_fonts (font families the copy needs installed). When locked to a project, output must be under its renders/.",
    inputSchema: { project: P, output: z.string(), revision: REV, include_unused: z.boolean().default(false) },
  }, wrap((a, signal) => { requireRevision(a.revision); return api.packageProject(proj(a.project), { out: a.output, revision: a.revision, includeUnused: a.include_unused, signal }); }));
  s.registerTool("index_moments", {
    description: "Build the moment catalog of the project's media as a background job (render_status / cancel_job): one decode per file version measures shot boundaries, sharpness, motion, light, contrast, sound level and near-duplicates every 0.25 s; a file already indexed at its version is skipped. words=true also transcribes sound with no kept transcript (needs a transcription engine); subjects=true finds faces (uv and the face model already downloaded). Nothing in the timeline changes. Then find_moments.",
    inputSchema: { project: P, assets: z.array(z.string()).optional(), words: z.boolean().default(false), subjects: z.boolean().default(false), wait_seconds: z.number().default(30) },
  }, async (a, { signal }) => {
    let project: string;
    try { project = proj(a.project); } catch (e) { return fail(e); }
    return waitJob(startJob("moments", project, (progress, signal) => api.moments.index(project, { assets: a.assets, words: a.words, subjects: a.subjects, signal, progress })), a.wait_seconds, signal);
  });
  s.registerTool("find_moments", {
    description: "Search the moment catalog (index_moments first). query words match moment labels (annotate_moment), transcript words, file names and measured tags (EN or VI: face/mặt, static/tĩnh, moving, fast/nhanh, dark/tối, bright/sáng, sharp/nét, blurry/mờ, quiet/yên lặng, loud, speech/lời nói, duplicate, annotated, and of the sound: transient/tiếng động, tonal, noise/tiếng ồn, rhythm/nhịp, clipped/vỡ tiếng); there is no visual or sound concept model, so a thing nobody labelled or said (an animal, an action, a bark) matches nothing: label it with annotate_moment. A detected sound onset is a moment of kind 'sound' (confidence from its rise), never identified as a source; sound.speech is heard, none heard or unchecked (no transcript: never assume no speech). Each result: asset, source start/end, quality 0..1, confidence, tags, exclusions (dark, overexposed, flat, blurry, duplicate, short: left out unless include_excluded or asked for by tag), the measured signals and sound, provenance, where the timeline already shows it (on_timeline), the add_clip op that inserts it and, for sound on the timeline, a keep_sound op that keeps only that sound on that clip.",
    inputSchema: { project: P, query: z.string().optional(), tags: z.array(z.string()).optional(), asset: z.string().optional(), min_quality: z.number().min(0).max(1).optional(), include_excluded: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(20) },
  }, wrap((a) => api.moments.find(proj(a.project), { query: a.query, tags: a.tags, asset: a.asset, minQuality: a.min_quality, includeExcluded: a.include_excluded, limit: a.limit })));
  s.registerTool("find_sounds", {
    description: "Search the person's own sound effects and music (their sound folders, the same for every project). query words match file names, subfolder names and the files' tags, accents optional; there is no sound recognition, so a file is a 'whoosh' only if it is named or tagged so. Filters use measurements: kind (one_shot, loop, music, bed), brightness (low, mid, high), clear_hit, length, tempo, loudness. New and changed files are measured by the search itself, those the query names first, for about 20 s: while remaining > 0 the answer covers only the measured ones, so call again (finished measurements are kept, a cancelled or timed-out call loses only the files it was on). Each result: path, why it matched, seconds, lufs, kind, brightness, tempo_bpm, hit {at, clear} and the op that places it (place_sound: its hit lands on a time or, with on_beat, on the music's beat; music and beds: add_clip on the music track). total and shown say what was cut. With no folder set or nothing fitting, hint says so: use add_sound_effect for a synthesized whoosh, riser, pop or hit.",
    inputSchema: z.strictObject({ query: z.string().optional(), kind: z.enum(SOUND_KINDS).optional(), brightness: z.enum(BRIGHTNESS).optional(), clear_hit: z.boolean().optional(), min_seconds: z.number().optional(), max_seconds: z.number().optional(), min_bpm: z.number().optional(), max_bpm: z.number().optional(), min_lufs: z.number().optional(), max_lufs: z.number().optional(), limit: z.number().int().min(1).max(100).default(8) }),
  }, wrap((a, signal) => api.sounds.find({ ...a, signal })));
  s.registerTool("sound_folders", {
    description: "Name or forget a folder of the person's own sounds (kept for every project; nothing in it is ever written or moved). Only when the person gave that folder. find_sounds lists the folders.",
    inputSchema: z.strictObject({ action: z.enum(["add", "remove"]), path: z.string() }),
  }, wrap((a) => (a.action === "add" ? api.sounds.add(a.path) : api.sounds.remove(a.path))));
  s.registerTool("suggest_shorts", {
    description: "Ranked, non-overlapping candidate stretches of ONE source video asset that could stand alone as shorts, from what index_moments words=true saved (nothing is analysed, transcribed or changed). Each: start/end in source seconds, duration, opening, text, the measured reasons, the signals they come from (words_per_second, speech_db, dead_air, picture_quality, opens, start_in_pause, end_in_pause, faults), warnings ({code, args, message}: a cut not in a measured pause or inside the sound, a dark or blurry picture) and the annotate_moment labels that overlap it. Sentences end at punctuation or a long pause; cuts lie in measured quiet. The ranking is heuristic and does not judge meaning: read the text, and choose your own stretches when they are better. It works on the source file, not on timeline edits. asset may be left out when the project has one video.",
    inputSchema: z.strictObject({ project: P, asset: z.string().optional(), min_length: z.number().optional(), max_length: z.number().optional(), limit: z.number().optional() }),
  }, wrap((a) => api.shorts.suggest(proj(a.project), { asset: a.asset, min: a.min_length, max: a.max_length, limit: a.limit })));
  s.registerTool("make_shorts", {
    description: "Turn stretches of ONE source video asset into shorts, each its OWN new project folder under output (outside the project, or under its renders/), as a background job (render_status / cancel_job). picks: [{start, end, title?}] in seconds of the source video (from suggest_shorts or your own). Each project plays that stretch of the source file where it is (no copy), with captions from the saved words (captions: a caption preset, or off; index_moments words=true first, nothing is transcribed here) and, when the shape differs, the subject followed if uv and the face model are already there, else fit blur (framing says which and why). An end that would cut into sound moves to a measured pause within 1 s (asked and used times are reported, warnings say what could not be checked). Works from the source file, not the timeline's edits; renders nothing; an existing folder is never written into; the source project is not changed. A short that fails is listed in failed and the others are made; cancel keeps the finished ones.",
    inputSchema: z.strictObject({ project: P, asset: z.string().optional(), picks: z.array(z.strictObject({ start: z.union([z.number(), z.string()]), end: z.union([z.number(), z.string()]), title: z.string().optional() })),
      output: z.string(), preset: z.string().optional().describe("canvas preset of the shorts (shorts)"), captions: z.string().optional().describe("caption preset (tiktok), or off"), wait_seconds: z.number().default(30) }),
  }, async (a, { signal }) => {
    let project: string;
    try { project = proj(a.project); } catch (e) { return fail(e); }
    return waitJob(startJob("shorts", project, (progress, signal) => api.shorts.make(project, { asset: a.asset, picks: a.picks, out: a.output, preset: a.preset, captions: a.captions, signal, progress })), a.wait_seconds, signal);
  });
  s.registerTool("cache", {
    description: "Storage: action=info lists what the project and the user cache hold by owner and kind - user (media, renders, fonts, history: never removed), cache (.agentcut/cache: analyses, mattes, stems, transcripts, moment catalogs, scan memos), previews (frames, sheets, Play drafts, library stills, chat frames), tmp (render scratch), shared (the user cache, for every project: proxies, luts (HDR conversion) and analyses (made with no project open), removable, refused if linked; helper_runs, removable; models, never removed) - with referenced (the timeline needs it now; transcripts and moment catalogs of its media, and all of them while a media file is missing; so are the mattes, stems and analyses that may come from a missing file, which no prune removes; missing_media lists those files), stale (nothing asks for it again), ages, and reclaimable (what a plain prune frees); warnings when the project's generated files pass 5 GB (nothing is removed for it). action=prune deletes generated files: stale first, then unreferenced, oldest first (max_mb: until the total fits, then referenced ones too - prepare rebuilds analyses, mattes and stems; transcripts need the transcription engine again, catalogs index_moments; older_than: e.g. '7d'; area: cache, previews, proxies, or shared = the user cache's LUTs and analyses, made again when needed; proxies and shared go only when named, whole: no max_mb or older_than; dry_run: list, remove nothing). A file an open reader holds (a cached picture's matte or LUT, a running render's mattes and stems, a Play being shown, a proxy) is left and listed in held; files open in another process (Windows) in in_use. Except with area=shared it also removes render scratch a gone process left in .agentcut/tmp and vision helper run dirs in the user cache. previews/ is capped automatically (AGENTCUT_PREVIEWS_MAX_MB, default 200).",
    inputSchema: { project: P, action: z.enum(["info", "prune"]).default("info"), max_mb: z.number().optional(), older_than: z.string().optional(), area: z.enum(PRUNE_AREAS).optional(), dry_run: z.boolean().default(false) },
  }, wrap((a, signal) => (a.action === "prune" ? api.cache.prune(proj(a.project), { maxMb: a.max_mb, olderThan: a.older_than, area: a.area, dryRun: a.dry_run, signal }) : api.cache.info(proj(a.project), signal))));
  s.registerTool("export_timeline", {
    description: "Hand the edit to a human editor: write an FCPXML (Final Cut Pro) or OTIO (OpenTimelineIO: DaVinci Resolve, Premiere, Avid) project that references the original media. Two lists of {id, type, reason}: skipped (not exported) and approximated (exported in another form). bake=true also renders what the format cannot carry (grades, masks, text styles, effects, speed ramps, ducking, processed sound) into ProRes and WAV files in a folder beside the project file, so it looks and sounds like the render, and lists them in baked (file, clips, frames, reasons, bytes); what the format carries stays editable. Slower and large: dry_run=true first says what would be written, its size and time. A baking export runs as a job: it waits up to wait_seconds, else returns job_id for render_status (cancel_job stops it). Missing mattes, stems or smooth frames: not_prepared.",
    inputSchema: { project: P, format: z.enum(INTERCHANGE_NAMES).optional().describe(`default: from the output extension (${extsOf(INTERCHANGE_FORMATS, ", ")}); fcpxml when there is no output`), output: z.string().optional(), bake: z.boolean().default(false), dry_run: z.boolean().default(false).describe("with bake: write nothing, say what would be"), wait_seconds: z.number().default(55).describe("with bake") },
  }, async (a, { signal }) => {
    let project: string;
    try { project = proj(a.project); } catch (e) { return fail(e); }
    const write = (signal: AbortSignal, progress?: (d: number, n: number) => void) => api.exportTimeline(project, { format: a.format, out: a.output, bake: a.bake, dryRun: a.dry_run, signal, progress });
    if (!a.bake || a.dry_run) return wrap((_: {}, signal) => write(signal))({}, { signal });
    return waitJob(startJob("export", project, (progress, signal) => write(signal, progress)), a.wait_seconds, signal);
  });
  s.registerTool("export_captions", {
    description: `Write the captions clips as a subtitle file (${extsOf(SUB_FORMATS, " or ")}) in timeline time, same pages as the burned-in captions. For a soft subtitle track inside the video use render subtitles=true.`,
    inputSchema: { project: P, output: z.string().optional().describe(`${extsOf(SUB_FORMATS, " or ")} path`), format: z.enum(SUB_NAMES).optional(), ids: z.array(z.string()).optional().describe("only these captions clips") },
  }, wrap((a, signal) => api.exportCaptions(proj(a.project), { out: a.output, format: a.format, ids: a.ids, signal })));
  s.registerTool("render_status", { description: "Status/result of a background job: render, prepare, import or index_moments (waits up to wait_seconds; cancelling this call leaves the job running). status is running, done, failed or cancelled. A prepare that is downloading a model shows download {model, bytes, total_bytes} while it runs.", inputSchema: { job_id: z.string(), wait_seconds: z.number().default(30) } }, (a) => waitJob(a.job_id, a.wait_seconds));
  s.registerTool("cancel_job", {
    description: `Stop a running render, prepare, import or index_moments job and wait until it has stopped: its part file, temp files and reserved output name are gone when this returns. A cancel takes effect until a render's output is written; after that the render is done (the output stays, the contact sheet and loudness are skipped and marked), except that a cancel which lands in the subtitle mux ends the job cancelled and leaves the output without its subtitle stream (error.hint names the file). Replies with the status the job reached: cancelled (error.code aborted), or done / failed if it finished first. A finished job is returned unchanged while the server keeps it (the newest ${JOBS_KEPT} finished jobs); an unknown or forgotten job_id is not_found.`,
    inputSchema: { job_id: z.string() },
  }, async (a) => {
    const m = runner.cancel(a.job_id, "the job was cancelled");
    if (!m) return noJob(a.job_id);
    await m.promise;
    return jobReply(m, m.record.status !== "failed");
  });
  s.registerTool("view_image", { description: "Return a local PNG/JPG (e.g. a render's contact_sheet) as an image.", inputSchema: { path: z.string() } },
    async (a) => { try { return { content: [image(viewable(a.path))] }; } catch (e) { return fail(e); } });

  s.registerTool("probe_media", { description: "Duration, size, fps, audio, alpha of a media file (video/image/audio/Lottie).", inputSchema: { path: z.string() } }, wrap((a) => api.probe(a.path)));
  s.registerTool("analyze_beats", { description: "Tempo, beat times and bar starts of a music file (use with snap_to_beats). A beat time is where the sound is heard to attack (halfway up a soft one).", inputSchema: { path: z.string(), max_beats: z.number().int().default(128) } },
    wrap(async (a, signal) => api.cutBeats(await api.analyze.beats(a.path, signal), a.max_beats)));
  s.registerTool("analyze_scenes", { description: "Shot boundaries of a video: cut times + shot list.", inputSchema: { path: z.string(), threshold: z.number().optional() } }, wrap((a, signal) => api.analyze.scenes(a.path, a.threshold, signal)));
  s.registerTool("analyze_silence", { description: "Silent and speech ranges (see op remove_silence).", inputSchema: { path: z.string(), noise_db: z.number().optional(), min_silence: z.number().optional() } }, wrap((a, signal) => api.analyze.silence(a.path, a.noise_db, a.min_silence, signal)));
  s.registerTool("measure_loudness", { description: "EBU R128 integrated loudness (LUFS), range and true peak.", inputSchema: { path: z.string() } }, wrap((a, signal) => api.analyze.loudness(a.path, signal)));
  s.registerTool("analyze_subject", { description: "Subject centre over time (a face found by YuNet, with a confidence score per sample, else the most salient region; x/y 0..1 of the frame). The result says what it followed: subject = face|saliency|mixed|none, plus warnings when it is unsure. Needs uv; cached. With a project open (project arg, or the one create_project / open_project remembered) the result is cached in that project, and auto_reframe on a clip covering the same range at the same fps reuses it; with none it is cached in the user cache. The 0.23 MB face model is downloaded only with allow_download=true; without it a missing model fails with code model_not_cached. Usually you want op auto_reframe / track_to instead.", inputSchema: { path: z.string(), fps: z.number().optional(), allow_download: z.boolean().default(false), project: z.string().optional() } }, wrap((a, signal) => api.analyze.subject(a.path, a.fps, a.allow_download, a.project ? proj(a.project) : state.project, signal)));
  s.registerTool("suggest_zooms", {
    description: "Where a screen recording clip is worth zooming in (typing in a field, a menu or dialog opening), read from the changes in its picture (cached). Changes nothing. Returns zooms [{start, end (timeline seconds), region (the part of the picture shown), zoom, reason (typing | opened | changed), why, confidence, op}] and revision. Show them to the person, then apply_ops the ops they keep in ONE batch (one undo step); region, start and end may be corrected first. Left out: scrolling, page changes, video, spinners, clocks, the mouse alone, and places already zoomed or large enough. A heuristic: LOOK at the result.",
    inputSchema: z.strictObject({ project: P, id: z.string() }),
  }, wrap((a, signal) => api.suggestZooms(proj(a.project), a.id, signal)));
  s.registerTool("clip_words", {
    description: "The words of a video/audio clip, to cut by word instead of by time, and the takes said again. Returns transcript (pass it to op cut_words), words [{i, text, start, end (timeline seconds), played, clip (the piece that plays it, when not id)}] and takes: one group per sentence said more than once, each attempt with words [first, last], text, start, end, reason (restart | repeat | correction | stutter) and confidence; stays = the attempt suggested to keep (the last), cut = the ranges that leave only it. approximate = no pause separates it, listen there. Nothing is cut: choose, then apply_ops [{op: cut_words, id, transcript, ranges}]; keeping another attempt means cutting the others. Transcribes and saves the file's words when none are saved. The takes are a heuristic on the engine's words: it misses a restart that goes on differently, and an engine may write a sentence said twice only once.",
    inputSchema: z.strictObject({ project: P, id: z.string() }),
  }, wrap((a, signal) => api.words(proj(a.project), a.id, signal)));
  s.registerTool("read_speech", {
    description: "The speech of ONE video or audio asset as numbered passages (sentences where they can be told, else stretches between measured pauses), to choose an edit by what is said. Returns transcript and passages [{n, start, end (seconds of the source file), seconds, text, unmeasured?: edges with no pause beside them}], passages_total and next (pass it as from; null: no more). query keeps the passages a phrase of whole words lies in (typed without accents it finds accented words). Needs index_moments words=true; changes nothing. Put picks on the timeline with apply_ops [{op: add_passages, asset, transcript, picks: [{first, last?, title?, reason?}]}]; dry_run=true shows text, lengths and warnings first.",
    inputSchema: z.strictObject({ project: P, asset: z.string().optional(), query: z.string().optional(), from: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(200).optional() }),
  }, wrap((a) => api.speech(proj(a.project), a)));
  s.registerTool("suggest_cuts", {
    description: "The rough cut of a talking video/audio clip: its filler words, long silences and takes said again as ONE list, in time order, with nothing cut. Returns list (pass it to op rough_cut), cuts [{cut, kind (filler | silence | take), start, end (timeline seconds), text (the words it removes), why, confidence, approximate (no pause separates it: listen there), within (the take that holds it: cutting that take takes it along), saves_seconds}], not_proposed [{kind, start, end, text, why}] and saves_seconds (all of them). A pause over min_silence s (1) is shortened to keep_silence s (0.5); shorter pauses stay. Suggest, let the person choose, then apply_ops [{op: rough_cut, id, list, cuts: [numbers]}] with the same settings: one undo step, its result's restore puts each stretch back. Transcribes and saves the file's words when none are saved. Heuristics on the engine's words and the measured sound: it misses fillers the engine leaves out, and cannot tell a pause meant for effect from dead air.",
    inputSchema: { project: P, id: z.string(), min_silence: z.number().optional(), keep_silence: z.number().optional(), fillers: z.array(z.string()).optional() },
  }, wrap((a, signal) => api.suggestCuts(proj(a.project), a.id, a, signal)));
  s.registerTool("transcribe", { description: "Word-level transcript (needs whisper.cpp + AGENTCUT_WHISPER_MODEL, or openai-whisper). model: a ggml model file (whisper.cpp) or a model name (openai-whisper), instead of AGENTCUT_WHISPER_MODEL. start/end (seconds of the media; start defaults to 0, end to the media end) transcribe only that stretch: pass the speech only, since whisper may invent text over a long music-only stretch; word times stay in media seconds, within start/end. Silences are left out before whisper (skipped_leading = seconds left out at the start); a music lead-in is not silence and still needs start.",
    inputSchema: { path: z.string(), language: z.string().optional(), model: z.string().optional(), start: TIME.optional(), end: TIME.optional() } }, wrap((a, signal) => api.analyze.transcribe(a.path, a.language, a.model, a.start, a.end, signal)));
  s.registerTool("tts", { description: "Text-to-speech into an audio file (voice: OS voice e.g. 'Linh' via say/SAPI/espeak, 'piper[:model.onnx]', or 'openai:<voice>'; see list_voices). rate: words/min. The output may not replace the project's own files. Returns path, duration and each sentence's [start, end]. To put speech on the timeline use op add_voiceover.",
    inputSchema: { text: z.string(), output: z.string().describe("audio file to write, e.g. voice.wav"), voice: z.string().optional(), rate: z.number().optional(), project: P } }, wrap((a, signal) => api.analyze.tts(a.text, a.output, a.voice, a.rate, lockedRoot ? proj(a.project) : (a.project ?? state.project), signal)));
  s.registerTool("list_fonts", { description: "Search installed fonts (use the name in a text clip's font).", inputSchema: { query: z.string().optional() } }, wrap((a) => api.fonts(a.query)));
  s.registerTool("list_voices", { description: "Installed text-to-speech voices (lang filter e.g. 'vi').", inputSchema: { lang: z.string().optional() } }, wrap((a, signal) => api.voices(a.lang, signal)));
  s.registerTool("report_feedback", {
    description: `Tell the AgentCut maintainers what to improve. ${FEEDBACK_GUIDE} Returns the note id (merged=true if someone reported it before).`,
    inputSchema: {
      kind: z.enum(FEEDBACK_KINDS),
      title: z.string().describe("one line, e.g. 'no op to detach audio from a video clip'"),
      details: z.string().optional().describe("what you tried, what happened, what you expected"),
      area: z.string().optional().describe("op/tool/feature involved, e.g. add_captions, render, fonts"),
      severity: z.enum(SEVERITIES).optional(),
      suggestion: z.string().optional().describe("how it could work instead"),
    },
  }, wrap((a, signal) => api.feedback.add({ ...a, source: "mcp" }, signal)));
  s.registerTool("feedback_summary", {
    description: "Ranked improvement backlog built from agent notes + automatically logged errors, guessed names, rejected batches, slow calls and render speed. markdown=true returns a report.",
    inputSchema: { days: z.number().optional(), markdown: z.boolean().default(false) },
  }, async (a, extra) => { try { return a.markdown ? { content: [text((await api.feedback.report(undefined, a.days, extra.signal)).markdown!)] } : ok(await api.feedback.summary(a.days, undefined, extra.signal)); } catch (e) { return fail(e); } });
  s.registerTool("resolve_feedback", { description: "Mark a feedback note resolved/wontfix after improving AgentCut.", inputSchema: { id: z.string(), status: z.enum(["resolved", "wontfix", "open"]).default("resolved"), note: z.string().optional() } },
    wrap((a, signal) => api.feedback.resolve(a.id, a.status, a.note, signal)));
  const stale = Object.keys(TOOL_POLICY).filter((n) => !registered.has(n));
  if (stale.length) throw new Error(`TOOL_POLICY names tools that are not registered: ${stale.join(", ")}`);
  return s;
}

// Inside the SDK client's close sequence (stdin end, 2 s, SIGTERM, 2 s, SIGKILL); children get 1.5 s of it (proc.ts stopOnAbort).
const SHUTDOWN_MS = 1900;
let stopping: Promise<void> | undefined;
/** Wait until no job is running, no accepted tool call is unanswered and every reply has left the process (jobs and calls that start
 *  meanwhile count: startJob aborts them at once). A reply counts as sent when the transport's send resolves, which is when stdout took
 *  all of it ('drain' if the pipe was full); an empty write is no barrier under bun. Not covered: a request read after this loop has
 *  exited gets no reply. The SDK's server.close() does neither: it drops in-flight handlers and writes nothing. */
async function drain() {
  while ([...runners].some((r) => r.hasRunning()) || calls.size || sends.size) {
    await Promise.allSettled([...[...runners].flatMap((r) => r.runningPromises()), ...calls, ...sends]);
    await new Promise((r) => setImmediate(r)); // the SDK sends a handler's reply in microtasks after it returns
  }
}
/** The one stop path (stdin EOF, SIGTERM, SIGINT, SIGHUP): abort every running job, wait a bounded time for their cleanup
 *  (children stopped, part files and render temp removed) and for every accepted call to be answered, then exit. A job whose cleanup has not
 *  run by then (a child that outlasts its grace, an event loop held up) has its render temps removed right before the exit; its children are
 *  SIGKILLed by then (stopOnAbort's grace, 1.5 s, ends inside the budget) or at the exit (the reaper on POSIX, the job object on Windows).
 *  Idempotent: a second signal during shutdown does nothing. */
export function shutdown(code: number) {
  stopping ??= (async () => {
    const reason = new EditError("the server is shutting down", "aborted");
    for (const r of runners) r.abortAll(reason); // mark runners shuttingDown BEFORE aborting tool-call signals so waitJob does not turn shutdown aborts into "cancelled"
    stopCalls.abort(reason);
    const until = Date.now() + SHUTDOWN_MS;
    await Promise.race([drain(), new Promise((r) => setTimeout(r, SHUTDOWN_MS))]);
    removeLiveTemps(until);
    process.exit(code);
  })();
}

/** how long a refusal to start waits for stderr to take its reason (a full pipe that a launcher reads late) before it exits without it */
const STDERR_WAIT_MS = 20_000;
export async function startMcp() {
  let server: ReturnType<typeof buildServer>;
  try { installComplete(); server = buildServer(); } catch (e: any) { // stdout is the protocol stream, launched as `agentcut mcp` too: a refusal to start goes to stderr
    // exits from the write callback (as cli.ts emit): a pipe may take the bytes after write() returns, and process.exit() would cut them; a full
    // pipe nobody reads holds that callback back, so it exits after STDERR_WAIT_MS anyway. Never returns, so `agentcut mcp` goes no further
    // shortcut: on Windows the write itself blocks the process on a full pipe, so the timer cannot fire (diag PR #84, run 46578222751; the
    // refusal is the first stderr write, so only a pipe other processes filled blocks it). Upgrade when Node or Bun can write a Windows pipe without blocking.
    const code = e instanceof EditError && e.code === "usage" ? 2 : 1;
    return new Promise<never>(() => {
      setTimeout(() => process.exit(code), STDERR_WAIT_MS);
      process.stderr.write(`agentcut mcp: ${e?.message ?? e}${e?.hint ? ` (${e.hint})` : ""}\n`, () => process.exit(code));
    });
  }
  for (const [sig, n] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]] as const) process.on(sig, () => shutdown(128 + n));
  process.stdin.on("end", () => shutdown(0)).on("close", () => shutdown(0));
  // a closed reader must not change the exit code: the reply is lost, the stop goes on (bounded by SHUTDOWN_MS)
  process.stdout.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE" && e.code !== "ERR_STREAM_DESTROYED") throw e; });
  const transport = new StdioServerTransport();
  const send = transport.send.bind(transport);
  transport.send = (m) => { const p = send(m); sends.add(p); const del = () => sends.delete(p); p.then(del, del); return p; };
  await server.connect(transport);
}

const self = process.argv[1] ?? "";
if (/mcp\.(ts|js)$/.test(self) || /agentcut-mcp$/.test(self)) startMcp();
