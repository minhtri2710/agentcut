// The UI's chat panel: a locally installed agent CLI run on one message, with agentcut's own MCP server for the open project as its tools.
// No model keys live here: each CLI uses its own login. Its output becomes chat events for the page.
// claude, pi and omp print JSON lines; devin speaks ACP (Agent Client Protocol) on stdio, and this side answers its permission requests.
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type Scope, scopeText, type Selection } from "./changes.ts";
import { EditError } from "./model.ts";
import { has, selfCommand, spawnChild, stopOnAbort, terminate } from "./proc.ts";
import { createFile, ensureDir, removeTemp } from "./safe-write.ts";

/** the frame the person pointed at with a message (ui.ts chatFrame): the revision and time, the region (0..1 of the frame), the clips drawn there, the picture */
export type FrameNote = { revision: number; t: number; region: [number, number, number, number]; image: string; url: string; clips: { id: string; type: string; track: string; clip_t: number; source_t: number | null }[] };
/** the model a CLI says gave an answer: model is what it asked for, resolved the model that stood for it when that differs (pi's aliases, such as claude-code/default) */
export type ModelUsed = { provider?: string; model: string; resolved?: string };
/** a conversation's model as the panel shows it: the last answer's, and the warning that holds (answered instead of usual: the CLI's default, or what answered before) */
export type ModelState = { last: ModelUsed; warning?: { why: "default" | "changed"; answered: string; usual: string } };

export type ChatEvent = ({ kind: "model" } & ModelUsed) | { kind: "user"; text: string; review?: boolean; scope?: Scope; selection?: Selection; frame?: FrameNote } | { kind: "session"; session: string } | { kind: "text"; text: string } | { kind: "tool"; name: string; input: unknown }
  | { kind: "tool_result"; ok: boolean; text: string } | { kind: "done"; session?: string; error?: string; stopped?: boolean }
  | { kind: "review"; id: string; status: "approved" | "rejected" | "expired"; revision?: number; reason?: string; alternative?: number; label?: string };

/** what the panel can drive: the CLIs found on PATH, or a hint to install one */
export const chatEngine = () => {
  const clis = CHAT_CLIS.filter((c) => has(c));
  return clis.length ? { available: true, clis } : { available: false, clis, hint: INSTALL };
};

/** agentcut's MCP server as this process can start it: the compiled binary re-invokes itself; otherwise mcp.ts/js beside this module, under bun with the launchers' flags */
export const mcpCommand = (): { command: string; args: string[] } => selfCommand("mcp", ["mcp"], import.meta.url);

/** review: the person reviews each edit before it applies (ui.ts): the MCP server sends apply_ops there with this run's token, and refuses every other tool that writes
 *  or fetches (undo, redo, prepare, render, exports, tts, a subject download, cache prune) */
export type Review = { url: string; token: string };
const instructions = (root: string, review?: Review, scope?: Scope) => `You are the editing assistant inside the AgentCut UI. The open project is ${root}; edit it only with the agentcut MCP tools (read guide first if unsure). Your working folder is a private scratch folder, not the project: give every file path as an absolute path. A human watches the same timeline and may edit too: take the revision from project_info before writing. Change only what the person mentions: what their words name, what they selected (given after their message) or pointed at in the frame. Pass only=[those clip ids] on each apply_ops and propose_alternatives; leave only out just when they ask about the whole video, the settings, tracks or existing markers. When another clip has to change too, ask them or say so: never widen only silently.${review ? " The human reviews each apply_ops batch before it applies: the call returns once they approved it, or fails with 'rejected' (do not resend it unchanged: ask what they want). Until then undo, redo, prepare, render, export_timeline, export_captions, tts, analyze_subject with allow_download and cache prune are refused: ask the human to run them. A dry run speaks no voiceover: its length is an estimate. When the request leaves real choices (two looks, two cut points), offer them with propose_alternatives: the human compares and picks one." : ""}${scope ? ` The human limited this conversation's edits: ${scopeText(scope)}. A batch that changes anything else (also through a ripple, an attachment or a computed length) is refused as out_of_scope; undo, redo and prepare are refused too. Ask the human when an edit needs more.` : ""}`;
/** the env of the locked agentcut MCP server a run starts */
const serverEnv = (root: string, review?: Review, scope?: Scope): Record<string, string> => ({ AGENTCUT_PROJECT: root, AGENTCUT_LOCK_PROJECT: "1",
  ...(review ? { AGENTCUT_REVIEW_URL: review.url, AGENTCUT_REVIEW_TOKEN: review.token } : {}), ...(scope ? { AGENTCUT_SCOPE: JSON.stringify(scope) } : {}) });
const mcpServers = (root: string, review?: Review, scope?: Scope) => ({ mcpServers: { agentcut: { ...mcpCommand(), env: serverEnv(root, review, scope) } } });

/** pi's default model as "provider/model", from its settings file in the directory pi itself uses; undefined when that cannot be told. Only settings.json is
 *  read (never the auth files), and pi is not started: its own startup is what may pick another model. */
function piDefault(): string | undefined {
  const dir = (process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")).replace(/^~(?=$|[\\/])/, homedir());
  if (!isAbsolute(dir)) return undefined; // pi would resolve it against the run's folder
  try {
    const s = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    return typeof s?.defaultProvider === "string" && typeof s?.defaultModel === "string" ? `${s.defaultProvider}/${s.defaultModel}` : undefined;
  } catch { return undefined; } // no settings file, or one that cannot be read: there is nothing to compare with
}

/** How each CLI the panel can drive runs one message (in the order the panel offers them): its name in the install hint, the JSON it prints (claude's
 *  stream-json, pi's json mode, which omp shares, or ACP on stdio), and its argv and the config files it reads (written before each run into its working
 *  folder, private to the editor and outside the project, so nothing a project holds is loaded from there; removed when the run ends).
 *  Each keeps the same rule: the agentcut MCP server is the only tool set it may use to change anything, and the CLI's own config is not touched.
 *  claude: no built-in tools, only this MCP server (its config read by path: argv is visible to other users), its tools allowed without asking, only the
 *  user's own settings. pi: .pi/mcp.json names the server (the folder trusted for the run), tools limited to codemode (a sandboxed script runner that
 *  sees only allowed tools) and agentcut's. omp: .mcp.json names it, no built-in tools. devin: ACP on stdio, given the locked server in session/new,
 *  Code mode, only agentcut MCP tools granted; inside a repository devin reads config and rules from every folder up to its root, so its folder is a root
 *  itself (an empty .git/HEAD). */
type Launch = { args: string[]; cwd: string; files: [string, string][] };
interface CliSpec { name: string; protocol: "claude" | "pi" | "acp"; defaultModel?: () => string | undefined; launch: (cwd: string, servers: string, session: string | undefined, prompt: string) => Omit<Launch, "cwd"> }
const CLIS = {
  claude: { name: "Claude Code (claude)", protocol: "claude", launch: (cwd, servers, session, prompt) => ({ files: [[join(cwd, "mcp.json"), servers]], args: ["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", join(cwd, "mcp.json"),
    "--setting-sources", "user", "--tools", "", "--allowedTools", "mcp__agentcut", "--permission-mode", "dontAsk", "--append-system-prompt", prompt, ...(session ? ["--resume", session] : [])] }) },
  pi: { name: "pi", protocol: "pi", defaultModel: piDefault, launch: (cwd, servers, session, prompt) => ({ files: [[join(cwd, ".pi", "mcp.json"), servers]], args: ["-p", "--mode", "json", "--approve", "--tools", "codemode,mcp__agentcut*",
    "--no-skills", "--no-context-files", "--no-prompt-templates", "--append-system-prompt", prompt, ...(session ? ["--session", session] : [])] }) },
  omp: { name: "omp", protocol: "pi", launch: (cwd, servers, session, prompt) => ({ files: [[join(cwd, ".mcp.json"), servers]], args: ["-p", "--mode", "json", "--no-tools", "--no-extensions", "--no-skills",
    "--no-context-files", "--no-lsp", "--append-system-prompt", prompt, ...(session ? ["--resume", session] : [])] }) },
  devin: { name: "devin", protocol: "acp", launch: (cwd) => ({ files: [[join(cwd, ".git", "HEAD"), ""]], args: ["acp", "--process-model", "in-process"] }) },
} satisfies Record<string, CliSpec>;
export type ChatCli = keyof typeof CLIS;
/** the CLIs the panel can drive, in the order it offers them */
export const CHAT_CLIS = Object.keys(CLIS) as ChatCli[];
export const isChatCli = (c: unknown): c is ChatCli => (CHAT_CLIS as readonly unknown[]).includes(c);
/** the model `cli` is set to use, where it can be told without running it */
export const defaultModel = (cli: ChatCli): string | undefined => (CLIS[cli] as CliSpec).defaultModel?.();

/** The conversation's model after an answer from `m`. A warning holds when `m` is not the CLI's default (`usual`, when known), or is another than the one
 *  before. An alias is compared as asked for, so what it stands for never raises one. */
export function answeredBy(state: ModelState | undefined, m: ModelUsed, usual: string | undefined): ModelState {
  const key = (x: ModelUsed) => (x.provider ? `${x.provider}/${x.model}` : x.model), answered = key(m), before = state && key(state.last);
  if (usual && answered !== usual) return { last: m, warning: { why: "default", answered, usual } };
  if (before && answered !== before) return { last: m, warning: { why: "changed", answered, usual: before } };
  const held = state?.warning;
  return { last: m, ...(held && held.why === "changed" ? { warning: held } : {}) };
}

/** a CLI's model report as an event, none when it names no model */
const modelUsed = (provider: unknown, model: unknown, resolved?: unknown): ChatEvent[] => {
  const name = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : "");
  return name(model) ? [{ kind: "model", ...(name(provider) ? { provider: name(provider) } : {}), model: name(model), ...(name(resolved) && resolved !== model ? { resolved: name(resolved) } : {}) }] : [];
};
const names = CHAT_CLIS.map((c) => CLIS[c].name);
const INSTALL = `install one of these agent CLIs and sign in once: ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}; then reload this page`;

/** How `cli` runs one message: its argv, working folder (its own below `scratch`, the editor's private folder), the config files it reads there, and
 *  the protocol it speaks. scope: what the run may change (its MCP server enforces it). */
export function chatLaunch(cli: ChatCli, root: string, scratch: string, session?: string, review?: Review, scope?: Scope): Launch & { protocol: CliSpec["protocol"] } {
  const spec: CliSpec = CLIS[cli], cwd = join(scratch, cli);
  return { cwd, ...spec.launch(cwd, JSON.stringify(mcpServers(root, review, scope)), session, instructions(root, review, scope)), protocol: spec.protocol };
}

const toolName = (n: unknown) => String(n).replace(/^mcp__agentcut_{1,2}/, ""); // claude, pi and devin: mcp__agentcut__<tool>; omp: mcp__agentcut_<tool>
/** where a JSON body starts inside an error text */
const BODY = /\[?\s*\{\s*"/;

/** the provider's own words inside an error body (the shapes providers use: error.message, message, detail), undefined when it has none */
function reason(v: any): string | undefined {
  if (typeof v === "string") return v.trim() || undefined;
  if (Array.isArray(v)) return reason(v[0]);
  if (!v || typeof v !== "object") return undefined;
  for (const k of ["error", "message", "detail", "details", "error_description"]) {
    const said = k === "error" && typeof v[k] === "string" ? undefined : reason(v[k]);
    if (said) return said;
  }
  return reason(typeof v.error === "string" ? v.error : undefined);
}

/** when the body says the limit ends beside its message: a time, or a wait in seconds */
function resets(v: any): string {
  for (const o of [v?.error, v]) {
    const at = o?.resets_at ?? o?.reset_at, wait = o?.resets_in_seconds ?? o?.retry_after_seconds ?? o?.retry_after;
    const when = new Date(typeof at === "number" && at < 1e12 ? at * 1000 : at ?? NaN);
    if (Number.isFinite(when.getTime())) return ` (resets ${when.toISOString().slice(0, 16).replace("T", " ")} UTC)`;
    if (Number(wait) > 0) return ` (try again in ${Math.ceil(Number(wait))} s)`;
  }
  return "";
}

/** A CLI's error as the person reads it. A provider's refusal arrives as "[status: ]{JSON body}": what stands before the body is kept, the body is
 *  replaced by the message in it (and its reset time, when the message has none), and a body with no message by a short note. Other text is unchanged. */
function errorText(raw: string, cli: string): string {
  const at = raw.search(BODY);
  if (at < 0) return raw;
  const head = raw.slice(0, at).trimEnd(), body = raw.slice(at).trim(), end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]")) + 1;
  let v: any, after = "", said: string | undefined;
  try { v = JSON.parse(body.slice(0, end)); after = body.slice(end).split("\n")[0]!; said = reason(v); } catch {
    // cut off, or not quite JSON: the message string is still there to read
    const m = /"(?:message|detail|error_description)"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(body);
    if (m) try { said = reason(JSON.parse(m[1]!)); } catch { said = undefined; }
  }
  const text = said === undefined ? `the provider gave no readable reason; run ${cli} in a terminal to see it`
    : errorText(said, cli) + (/(reset|retry|try again)\D*\d/i.test(said) ? "" : resets(v)) + after; // some wrap one body in another's message
  return head ? `${head} ${text}` : text;
}

/** the error of a CLI that ended without reporting one: the last line it wrote to stderr, or, when its last entry (a line with the indented and
 *  closing lines under it) holds a JSON body, that entry: an earlier log line never stands in for a later error */
function lastWords(stderr: string): string {
  const lines = stderr.trim().split("\n");
  let i = lines.length - 1;
  while (i > 0 && /^[\s}\]]/.test(lines[i]!)) i--;
  const entry = lines.slice(i).join("\n");
  return BODY.test(entry) ? entry : lines.at(-1)!;
}

const texts = (c: unknown) => (Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("") : String(c ?? "")).slice(0, 400);

/** one claude stream-json line as chat events (an unknown line is none) */
export function chatEvents(line: string): ChatEvent[] {
  let m: any;
  try { m = JSON.parse(line); } catch { return []; }
  if (m.type === "system" && m.subtype === "init" && m.session_id) return [{ kind: "session", session: m.session_id }];
  const parts: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
  if (m.type === "assistant") return [...(m.error || m.message?.model === "<synthetic>" ? [] : modelUsed(undefined, m.message?.model)), // claude's own error reply is no model's answer
    ...parts.flatMap((p): ChatEvent[] => p.type === "text" && p.text ? [{ kind: "text", text: m.error ? errorText(p.text, "claude") : p.text }] : p.type === "tool_use" ? [{ kind: "tool", name: toolName(p.name), input: p.input }] : [])];
  if (m.type === "user") return parts.filter((p) => p.type === "tool_result").map((p) => ({ kind: "tool_result", ok: !p.is_error, text: texts(p.content) }));
  if (m.type === "result") return [{ kind: "done", session: m.session_id, ...(m.is_error ? { error: String(m.result ?? m.subtype) } : {}) }];
  return [];
}

/** One pi or omp --mode json line as chat events: the session, each finished assistant message (its model, text, tool calls), each tool result, the end. `last` keeps the session id and the last error for the end. */
export function piEvents(line: string, last: { session?: string; error?: string } = {}): ChatEvent[] {
  let m: any;
  try { m = JSON.parse(line); } catch { return []; }
  if (m.type === "session" && m.id) { last.session = m.id; return [{ kind: "session", session: m.id }]; }
  if (m.type === "agent_end") return [{ kind: "done", session: last.session, ...(last.error ? { error: last.error } : {}) }];
  if (m.type !== "message_end" || !m.message) return [];
  const msg = m.message, parts: any[] = Array.isArray(msg.content) ? msg.content : [];
  if (msg.role === "assistant") {
    if (msg.stopReason === "error") last.error = String(msg.errorMessage ?? "the model request failed");
    return [...modelUsed(msg.provider, msg.model, msg.responseModel),
      ...parts.flatMap((p): ChatEvent[] => p.type === "text" && p.text ? [{ kind: "text", text: p.text }] : p.type === "toolCall" ? [{ kind: "tool", name: toolName(p.name), input: p.arguments }] : [])];
  }
  if (msg.role === "toolResult") return [{ kind: "tool_result", ok: !msg.isError, text: texts(msg.content) }];
  return [];
}

const ACP_TOOL = /^mcp_{1,2}agentcut_{1,2}[a-z_]+$/;
/** Whether an ACP permission request is for an agentcut MCP tool (devin names them in toolCall._meta["cognition.ai/permissionRule"], or toolCall.name): only those are allowed, everything else is refused. */
export const acpAllowed = (toolCall: any) => ACP_TOOL.test(String(toolCall?.name ?? toolCall?._meta?.["cognition.ai/permissionRule"] ?? ""));

const CODE_MODE = "accept-edits";
/** how long an ACP agent may take to answer each call that sets a run up (not session/prompt: an answer takes as long as it takes) */
export const ACP_SETUP_MS = 60_000;

/** One message over ACP: initialize, load the session (its replayed history is not shown) or start one with the locked agentcut MCP server,
 *  select Code mode, answer permission requests, and stream chat events. Code mode asks for every shell command and for any write outside its folder (the scratch one);
 *  smart mode runs what a model judges safe without asking, and ask/plan modes block agentcut's writes. A setup call not answered in `setupMs` rejects. */
function acpRun(ch: ChildProcess, root: string, cwd: string, message: string, session: string | undefined, on: (e: ChatEvent) => void, setupMs: number, review?: Review, scope?: Scope): Promise<{ session?: string; error?: string }> {
  let next = 0, replaying = false, said = "", closed: string | undefined;
  const waits = new Map<number, (m: any) => void>(), shown = new Set<string>();
  const write = (o: unknown) => { if (ch.stdin?.writable) ch.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...(o as object) }) + "\n"); };
  const call = (method: string, params: unknown, ms?: number) => {
    if (closed !== undefined) return Promise.resolve({ error: { message: closed } });
    return new Promise<any>((ok, late) => {
      const id = ++next, timer = ms === undefined ? undefined : setTimeout(() => {
        waits.delete(id);
        late(new Error(`the agent did not answer ${method} within ${ms / 1000} s: check that it is signed in (run it once in a terminal), then send again, or press New chat to start a new conversation`));
      }, ms);
      waits.set(id, (m) => { clearTimeout(timer); ok(m); });
      write({ id, method, params });
    });
  };
  const setup = (method: string, params: unknown) => call(method, params, setupMs);
  const flush = () => { if (said.trim()) on({ kind: "text", text: said.trim() }); said = ""; };
  const rl = createInterface({ input: ch.stdout! });
  const settleClosed = (why: string) => {
    if (closed !== undefined) return;
    closed = why;
    rl.close();
    for (const ok of waits.values()) ok({ error: { message: why } });
    waits.clear();
  };
  ch.once("error", (e) => settleClosed(e.message));
  ch.once("close", (code) => settleClosed(`agent exited ${code ?? "unexpectedly"}`));
  rl.on("line", (l) => {
    let m: any;
    try { m = JSON.parse(l); } catch { return; }
    if (m.id !== undefined && !m.method) { waits.get(m.id)?.(m); waits.delete(m.id); return; }
    if (m.method === "session/request_permission") {
      const opts: any[] = m.params?.options ?? [], allow = acpAllowed(m.params?.toolCall);
      const pick = opts.find((o) => (allow ? o.kind === "allow_once" : o.kind === "reject_once")) ?? opts.find((o) => String(o.kind).startsWith(allow ? "allow" : "reject"));
      return write({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
    }
    if (m.method && m.id !== undefined) return write({ id: m.id, error: { code: -32601, message: "not offered by AgentCut" } }); // no file system or terminal for the agent through this client
    const u = m.params?.update;
    if (m.method !== "session/update" || !u || replaying) return;
    if (u.sessionUpdate === "agent_message_chunk") said += u.content?.text ?? "";
    else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      // a call is shown from its tool_call (devin sends bare updates first); devin names it in _meta, its title is prose ("Calling apply_ops from agentcut")
      if (u.sessionUpdate === "tool_call" && !shown.has(u.toolCallId)) { shown.add(u.toolCallId); flush(); on({ kind: "tool", name: toolName(u._meta?.["cognition.ai/toolName"] ?? u.title ?? "tool"), input: u.rawInput ?? {} }); }
      if (shown.has(u.toolCallId) && (u.status === "completed" || u.status === "failed")) on({ kind: "tool_result", ok: u.status === "completed", text: texts(u.rawOutput ?? u.content?.map?.((c: any) => c.content ?? c)) });
    }
  });
  const fail = (r: any) => reason(r?.error?.data) ?? r?.error?.message ?? String(r?.error ?? ""); // data holds the cause when message is only "Internal error"
  return (async () => {
    const init = await setup("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentcut", version: "1" } });
    if (init.error) return { error: fail(init) };
    const servers = [{ name: "agentcut", ...mcpCommand(), env: Object.entries(serverEnv(root, review, scope)).map(([name, value]) => ({ name, value })) }];
    let sid = session, fresh = false, modes: any;
    if (sid) { replaying = true; const r = await setup("session/load", { sessionId: sid, cwd, mcpServers: servers }); replaying = false; if (r.error) sid = undefined; else modes = r.result?.modes; }
    if (!sid) {
      const r = await setup("session/new", { cwd, mcpServers: servers });
      if (r.error || !r.result?.sessionId) return { error: fail(r) || "the agent started no session" };
      sid = r.result.sessionId as string; fresh = true; modes = r.result.modes;
      on({ kind: "session", session: sid });
    }
    if (modes?.currentModeId !== CODE_MODE) {
      const m = await setup("session/set_mode", { sessionId: sid, modeId: CODE_MODE });
      if (m.error) return { session: sid, error: `the agent did not switch to its ${CODE_MODE} mode: ${fail(m)}` };
    }
    const r = await call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: fresh ? `${instructions(root, review, scope)}\n\n${message}` : message }] });
    flush();
    return { session: sid, ...(r.error ? { error: fail(r) } : {}) };
  })();
}

/** Run `cli` on one message in the project `root`, each event to `on`. Its done event (stopped when `signal` aborted it) is the last one: a CLI prints
 *  its result and lives on for a moment, so the end it reported is kept until its process is gone, and whoever hears done can start the next run.
 *  scratch: the editor's private folder; the CLI works in its own folder there, holding the run's config (which carries the review token) from before it
 *  starts until before done, when the folder is emptied. review: its edits wait for the person (Review). scope: what its edits may change (changes.ts Scope). */
export function runChat(cli: ChatCli, root: string, scratch: string, message: string, session: string | undefined, on: (e: ChatEvent) => void, signal: AbortSignal, review?: Review, scope?: Scope, setupMs = ACP_SETUP_MS): Promise<void> {
  if (!has(cli)) throw new EditError(`agent CLI '${cli}' not found`, "missing_dependency", INSTALL);
  const L = chatLaunch(cli, root, scratch, session, review, scope);
  // the folder itself stays for the editor's life: a process a run left can still hold it as its working folder, which Windows will not remove
  mkdirSync(L.cwd, { recursive: true, mode: 0o700 });
  const left = () => existsSync(L.cwd) ? readdirSync(L.cwd).map((n) => join(L.cwd, n)) : []; // a temp cleaner, or an interrupt, may have taken the folder
  const clear = () => { for (const f of left()) rmSync(f, { recursive: true, force: true }); };
  clear(); // what an earlier run left or wrote there is never loaded
  let ch: ChildProcessWithoutNullStreams;
  try {
    for (const [f, text] of L.files) { ensureDir(L.cwd, dirname(f)); createFile(f, text, 0o600); }
    // group: the agent CLI starts its own tool processes, which the reaper then stops with it. Started here, not in the executor, so a refusal
    // (reaper_lost, unsafe_runtime_dir) throws to the caller as a missing CLI does
    ch = spawnChild(cli, L.args, { cwd: L.cwd, stdio: ["pipe", "pipe", "pipe"], group: true }) as ChildProcessWithoutNullStreams;
  } catch (e) { clear(); throw e; }
  return new Promise((ok) => {
    stopOnAbort(ch, signal);
    ch.stdin.on("error", () => {}); // a CLI that exits before reading: its close below reports it
    let err = "", done: ChatEvent | undefined;
    const end = (e: ChatEvent) => { if (e.kind === "done") done ??= e; else on(e); };
    ch.stderr.on("data", (c) => { err = (err + c).slice(-8000); });
    ch.on("error", (e) => { err += e.message; });
    if (L.protocol === "acp") acpRun(ch, root, L.cwd, message, session, end, setupMs, review, scope).then(
      (r) => { if (!signal.aborted) end({ kind: "done", session: r.session, ...(r.error ? { error: r.error } : {}) }); terminate(ch); },
      (e) => { if (!signal.aborted) end({ kind: "done", error: e.message }); terminate(ch); });
    else {
      ch.stdin.end(message); // on stdin: in argv a message that starts with '-' would be read as an option
      const last = {}, parse = L.protocol === "claude" ? chatEvents : (l: string) => piEvents(l, last);
      createInterface({ input: ch.stdout }).on("line", (l) => { for (const e of parse(l)) end(e); });
    }
    ch.on("close", async (code) => {
      for (const f of left()) await removeTemp(f);
      const e: ChatEvent = done ?? (signal.aborted ? { kind: "done", stopped: true } : { kind: "done", error: lastWords(err) || `${cli} exited ${code}` });
      on(e.kind === "done" && e.error ? { ...e, error: errorText(e.error, cli) } : e); // the one place every run's error passes
      ok();
    });
  });
}
