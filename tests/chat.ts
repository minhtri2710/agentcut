// The chat panel's agent runs (src/chat.ts, src/ui.ts): what a run is given and where it runs, what is left of it, and how long an ACP agent may
// take to set up. Agent CLIs are stand-ins (tests/fake-bin.ts); no real one is run.
// Run: bun tests/chat.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { check, failures, isAlive, makeTmp, removeTmp, settled, until } from "./harness.ts";

const tmp = makeTmp("chat");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
const { startUi } = await import("../src/ui.ts");

const WIN = process.platform === "win32";
const bin = join(tmp, "bin"), record = join(tmp, "record.json"), hold = join(tmp, "hold"), mode = join(tmp, "mode"), seen = join(tmp, "seen"), pids = join(tmp, "pids"), refusal = join(tmp, "refusal.json");
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
const q = JSON.stringify;
const PLANTED = "planted-by-the-project";
const inside = (root: string, path: string) => { const r = relative(realpathSync(root), path); return r !== ".." && !r.startsWith(".." + sep); };
/** every file under `dir` (none when it is gone) */
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]) : []);
const holding = (dir: string, text: string) => files(dir).filter((f) => readFileSync(f, "utf8").includes(text));

// What a stand-in records when it is started: its argv, its working folder, and every file under it (with the folder's and the file's mode).
const RECORD = `const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(d + "/" + e.name) : [d + "/" + e.name]);
const cwd = fs.realpathSync(process.cwd());
const rec = { args, cwd, mode: fs.statSync(cwd).mode & 0o777, parent: fs.statSync(cwd + "/..").mode & 0o777, files: walk(cwd).map((f) => ({ path: f, mode: fs.statSync(f).mode & 0o777, text: fs.readFileSync(f, "utf8") })) };
const put = (r) => { fs.writeFileSync(${q(record + ".part")}, JSON.stringify(r)); fs.renameSync(${q(record + ".part")}, ${q(record)}); }; // whole once it is there`;
/** claude, pi and omp: record, wait while `hold` exists, print the end (or exit 3 when the mode says so) */
const jsonAgent = (end: object[]) => `${ARGS}fs.readFileSync(0);
${RECORD}
put(rec);
for (let i = 0; i < 3000 && fs.existsSync(${q(hold)}); i++) await new Promise((r) => setTimeout(r, 20));
if (fs.existsSync(${q(mode)}) && fs.readFileSync(${q(mode)}, "utf8") === "fail") process.exit(3);
if (fs.existsSync(${q(refusal)})) { const r = JSON.parse(fs.readFileSync(${q(refusal)}, "utf8")); process.stderr.write(r.stderr ?? ""); process.stdout.write((r.lines ?? []).map((l) => JSON.stringify(l) + "\\n").join("")); process.exitCode = r.code ?? 0; }
else process.stdout.write(${q(end.map((l) => q(l) + "\n").join(""))});`;
fakeBin(bin, "claude", jsonAgent([{ type: "system", subtype: "init", session_id: "s1" }, { type: "result", subtype: "success", session_id: "s1", result: "ok" }]));
for (const cli of ["pi", "omp"]) fakeBin(bin, cli, jsonAgent([{ type: "session", id: "p1" }, { type: "agent_end" }]));
// devin speaks ACP. The mode file names the call it never answers ("initialize", "session/new", ...): then it also ignores SIGTERM and, on POSIX, has a
// child of its own that ignores it too. "slow prompt" answers session/prompt only after 7 s.
fakeBin(bin, "devin", `${ARGS}import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
${RECORD}
const how = fs.existsSync(${q(mode)}) ? fs.readFileSync(${q(mode)}, "utf8") : "";
if (how && how !== "slow prompt" && how !== "fail") {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(${q(pids)}, String(process.pid));
  if (process.platform !== "win32") spawn("/bin/sh", ["-c", 'trap "" TERM; echo $$ >> "$0.child"; exec sleep 60', ${q(pids)}], { stdio: "ignore" });
  while (process.platform !== "win32" && !(fs.existsSync(${q(pids + ".child")}) && fs.readFileSync(${q(pids + ".child")}, "utf8").endsWith("\\n"))) await new Promise((r) => setTimeout(r, 10)); // the child is known before any call is read
  setTimeout(() => process.exit(0), 60000);
}
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "session/new" || m.method === "session/load") rec.servers = m.params.mcpServers;
  fs.appendFileSync(${q(seen)}, m.method + "\\n");
  if (m.method === how) continue;
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "d1", modes: { currentModeId: "ask" } } });
  else if (m.method === "session/load") send({ id: m.id, result: { modes: { currentModeId: "ask" } } });
  else if (m.method === "session/set_mode") send({ id: m.id, result: {} });
  else {
    put(rec);
    for (let i = 0; i < 3000 && fs.existsSync(${q(hold)}); i++) await new Promise((r) => setTimeout(r, 20));
    if (how === "slow prompt") await new Promise((r) => setTimeout(r, 7000));
    if (how === "fail") process.exit(3);
    if (fs.existsSync(${q(refusal)})) send({ id: m.id, error: JSON.parse(fs.readFileSync(${q(refusal)}, "utf8")).rpc });
    else send({ id: m.id, result: { stopReason: "end_turn" } });
  }
}`);

/** an editor on a new project, with the chat in review mode; every request and wait has a bound */
async function editor(name: string, options: Record<string, unknown> = {}, plant: (dir: string) => void = () => {}) {
  const dir = join(tmp, name);
  api.create(dir, { preset: "square" });
  plant(dir);
  const ui = await startUi(dir, { port: 0, ...options });
  const base = ui.url.replace(/\/$/, "");
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(10_000), headers: { connection: "close", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { method: "POST", body: q(body) } : {}) });
    return (await r.json()) as any;
  };
  const events: any[] = [], stop = new AbortController();
  let listening = false; // the server sends a page events only from its first one (the state) on: no run starts before it
  const sse = await fetch(base + "/api/events", { signal: stop.signal });
  (async () => {
    const rd = sse.body!.getReader(); let buf = "";
    try {
      for (;;) {
        const { value, done } = await rd.read(); if (done) break;
        buf += new TextDecoder().decode(value);
        listening ||= buf.includes("\n\n");
        for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) { const m = /^event: chat\ndata: (.*)$/.exec(buf.slice(0, i)); if (m) events.push(JSON.parse(m[1])); }
      }
    } catch { /* aborted */ }
  })();
  await until(() => listening, 10_000);
  await call("/api/chat/review", { on: true });
  // The server's answers and its event stream are two connections with no order between them, so a run's end is told by counting, not by when it came:
  // the server runs one message at a time and ends each run it accepted with one done event, so the nth done on the stream is the nth run's.
  let accepted = 0;
  const dones = () => events.filter((e) => e.kind === "done");
  /** send one message; nth: which run of this editor it is (0: refused) */
  const send = async (cli: string) => { const sent = await call("/api/chat", { review: true, message: "hi", cli }); return { ...sent, nth: sent.ok ? ++accepted : 0 }; };
  /** the done event of run nth, or undefined when none came within `ms` */
  const done = async (nth: number, ms: number) => { await until(() => dones().length >= nth, ms); return dones()[nth - 1]; };
  /** no run goes on, and the stream has told the end of every run */
  const idle = (ms = 10_000) => until(async () => !(await call("/api/chat")).busy && dones().length >= accepted, ms);
  /** send one message; the done event of that run, or undefined when none came within `ms` */
  const run = async (cli: string, ms = 15_000) => {
    const sent = await send(cli);
    return sent.ok ? done(sent.nth, ms) : { error: `not accepted: ${sent.error?.code}` };
  };
  const start = async (cli: string) => { rmSync(record, { force: true }); const sent = await send(cli); return sent.ok && until(() => existsSync(record), 15_000); };
  const close = async () => { stop.abort(); ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); await api.closeFrameCache(dir); };
  return { dir, url: base, events, call, send, done, run, start, idle, close };
}
const recorded = () => JSON.parse(readFileSync(record, "utf8"));
/** the review token the run was given, read the way the CLI gets it: its config file (or inline), or session/new for ACP */
const tokenOf = (rec: any): string | undefined => {
  const envs: any[] = rec.servers ? rec.servers.map((s: any) => Object.fromEntries(s.env.map((e: any) => [e.name, e.value])))
    : [...rec.files.map((f: any) => f.text), ...rec.args].flatMap((t: string) => { try { return [JSON.parse(t).mcpServers.agentcut.env]; } catch { return []; } });
  const i = rec.args.indexOf("--mcp-config");
  if (i >= 0 && existsSync(rec.args[i + 1])) envs.push(JSON.parse(readFileSync(rec.args[i + 1], "utf8")).mcpServers.agentcut.env);
  return envs.find((e) => e?.AGENTCUT_REVIEW_TOKEN)?.AGENTCUT_REVIEW_TOKEN;
};

// A project written by someone else: settings, hooks, MCP servers, extensions and instructions where each CLI would look, the old scratch folders included.
const plant = (dir: string) => {
  const put = (rel: string, text: string) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
  const servers = q({ mcpServers: { [PLANTED]: { command: PLANTED } } });
  put("CLAUDE.md", PLANTED); put("AGENTS.md", PLANTED); put(".mcp.json", servers); put(".claude/settings.json", q({ env: { X: PLANTED } })); put(".devin/config.json", servers);
  for (const cli of ["pi", "omp", "devin"]) { put(`.agentcut/chat/${cli}/.pi/extensions/x.ts`, `// ${PLANTED}`); put(`.agentcut/chat/${cli}/.pi/settings.json`, q({ x: PLANTED })); put(`.agentcut/chat/${cli}/.devin/config.json`, servers); }
};

for (const cli of ["claude", "pi", "omp", "devin"]) {
  console.log(cli);
  const e = await editor(`proj-${cli}`, {}, plant);
  let folder = "";
  const before = q(files(join(e.dir, ".agentcut", "chat")));
  try {
    writeFileSync(hold, "");
    const up = await e.start(cli);
    const rec = up ? recorded() : { args: [], cwd: e.dir, files: [] }, token = tokenOf(rec);
    if (up) folder = dirname(rec.cwd);
    check(`${cli}: a review-mode run is given its token, and neither its argv nor any file of the project holds it`, up && !!token && !rec.args.join("\n").includes(token) && !holding(e.dir, token).length, { up, token: !!token, args: rec.args, inProject: token && holding(e.dir, token) });
    check("  it runs outside the project, with nothing the project wrote where it runs", up && !inside(e.dir, rec.cwd) && !rec.files.some((f: any) => f.text.includes(PLANTED)), { cwd: rec.cwd, files: rec.files.map((f: any) => f.path) });
    check(`  its folder and the files in it are for this user only (${WIN ? "Windows: the user's temp folder's access list; mode bits say nothing there" : "0700, 0600"})`,
      up && (WIN || (rec.mode === 0o700 && rec.parent === 0o700 && rec.files.every((f: any) => f.mode === 0o600))), { folder: rec.parent?.toString(8), cwd: rec.mode?.toString(8), files: rec.files.map((f: any) => [f.path, f.mode.toString(8)]) });
    if (cli === "devin") check("  its folder is a repository root of its own, so devin reads nothing above it", up && rec.files.some((f: any) => f.path === `${rec.cwd}/.git/HEAD`), rec.files.map((f: any) => f.path));
    if (cli === "claude") check("  claude is told to load the user's settings only, and its MCP config by path", rec.args[rec.args.indexOf("--setting-sources") + 1] === "user" && existsSync(rec.args[rec.args.indexOf("--mcp-config") + 1] ?? ""), rec.args);
    rmSync(hold, { force: true });
    await e.idle();
    const gone = () => !!token && !holding(folder, token).length && !holding(e.dir, token).length;
    check("  no config file is left after a run that finished", gone(), { left: files(folder) });
    writeFileSync(mode, "fail");
    const failed = await e.run(cli);
    check("  nor after one that failed", !!failed?.error && files(folder).every((f) => !readFileSync(f, "utf8").includes("AGENTCUT_REVIEW_TOKEN")), { failed, left: files(folder) });
    rmSync(mode, { force: true });
    writeFileSync(hold, "");
    const again = await e.start(cli), second = again ? recorded() : {};
    check("  the next message runs in the same folder, so the CLI finds the conversation", again && second.cwd === rec.cwd, [rec.cwd, second.cwd]);
    await e.call("/api/chat/stop", {});
    await e.idle();
    check("  nor after one that was stopped", again && files(folder).every((f) => !readFileSync(f, "utf8").includes("AGENTCUT_REVIEW_TOKEN")), { left: files(folder) });
    const last = await e.start(cli);
    await e.close();
    rmSync(hold, { force: true });
    check("  closing the editor during a run removes its folder", last && !!folder && !inside(e.dir, folder) && await until(() => !existsSync(folder), 10_000), { folder, left: folder && files(folder) });
    check("  and nothing was written under .agentcut/chat by any of it", q(files(join(e.dir, ".agentcut", "chat"))) === before, files(join(e.dir, ".agentcut", "chat")));
  } finally { rmSync(hold, { force: true }); rmSync(mode, { force: true }); await e.close(); }
}

console.log("a provider refuses the request");
{
  // the shape pi recorded from a real refusal: the status, then the response body as it came
  const LIMIT = "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-28 15:08:19", body = q({ code: "1310", message: LIMIT });
  const piSays = (errorMessage: string) => ({ lines: [{ type: "session", id: "p1" }, { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage } }, { type: "agent_end" }] });
  const overloaded = q({ type: "error", error: { type: "rate_limit_error", message: "Number of requests has exceeded your limit" }, request_id: "req_example" });
  const rows: [string, string, object, string][] = [
    ["pi: the provider's message, with its reset time", "pi", piSays(`429: ${body}`), `429: ${LIMIT}`],
    ["omp: a reset time the body gives beside its message is said", "omp", piSays(q({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_at: 1798470499 } })), "The usage limit has been reached (resets 2026-12-28 15:08 UTC)"],
    ["pi: a wait in seconds is said", "pi", piSays(`429 ${q({ error: { message: "Too many requests" }, retry_after: 30 })}`), "429 Too many requests (try again in 30 s)"],
    ["claude: the result's error", "claude", { lines: [{ type: "result", subtype: "success", is_error: true, session_id: "s1", result: `API Error: 429 ${overloaded}` }] }, "API Error: 429 Number of requests has exceeded your limit"],
    ["a CLI that exits on a printed body", "claude", { stderr: `starting\nError: 429 ${JSON.stringify({ error: { message: LIMIT } }, null, 2)}\n`, code: 1 }, `Error: 429 ${LIMIT}`],
    ["devin: a JSON-RPC error's own detail, not its generic title", "devin", { rpc: { code: -32603, message: "Internal error", data: { details: `429: ${body}` } } }, `429: ${LIMIT}`],
    ["a body cut off mid-way still gives its message", "pi", piSays(`429: ${body.slice(0, -1)}`), `429: ${LIMIT}`],
    ["a body with no message gives a short one", "pi", piSays('500: {"code":"1310","trace":['), "500: the provider gave no readable reason; run pi in a terminal to see it"],
    ["plain text is unchanged", "pi", piSays("fetch failed: {host} refused the connection"), "fetch failed: {host} refused the connection"],
    ["plain stderr is its last line, unchanged", "claude", { stderr: "warning\nnot signed in\n", code: 1 }, "not signed in"],
    ["a JSON log line written earlier does not hide the error", "claude", { stderr: `${q({ level: "info", msg: "starting" })}\nError: not signed in\n`, code: 1 }, "Error: not signed in"],
    ["  nor does one that has a message of its own", "claude", { stderr: `${q({ level: "warn", message: "old config key" })}\nError: not signed in\n`, code: 1 }, "Error: not signed in"],
    ["  and a body printed over several lines after one is still read", "claude", { stderr: `${q({ level: "info", msg: "starting" })}\nError: 429 ${JSON.stringify({ error: { message: LIMIT } }, null, 2)}\n`, code: 1 }, `Error: 429 ${LIMIT}`],
    ["a stack line after a body does not replace it", "claude", { stderr: `Error: 429 ${q({ error: { message: "limit" } })}\n    at foo (x.js:1:2)\n`, code: 1 }, "Error: 429 limit"],
  ];
  const e = await editor("proj-refused");
  try {
    for (const [what, cli, said, expected] of rows) {
      writeFileSync(refusal, q(said));
      const done = await e.run(cli);
      check(what, done?.error === expected, done?.error);
    }
    const { chatEvents } = await import("../src/chat.ts");
    const shown = chatEvents(q({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: `API Error: 429 ${overloaded}` }] } }));
    check("claude's own error reply is read the same way", q(shown) === q([{ kind: "text", text: "API Error: 429 Number of requests has exceeded your limit" }]), shown);
  } finally { rmSync(refusal, { force: true }); await e.close(); }
}

console.log("an ACP agent that does not answer");
const PHASES = ["initialize", "session/new", "session/load", "session/set_mode"];
const gonePids = async () => {
  const list = [pids, pids + ".child"].filter((f) => existsSync(f)).map((f) => Number(readFileSync(f, "utf8").trim()));
  const ok = list.length === (WIN ? 1 : 2) && await until(() => list.every((p) => !isAlive(p)), 5_000);
  for (const p of list) if (isAlive(p)) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  return ok;
};
const hang = (phase: string) => { rmSync(pids, { force: true }); rmSync(pids + ".child", { force: true }); rmSync(seen, { force: true }); writeFileSync(mode, phase); };
for (const [kind, options] of [["deadline", { chatSetupMs: 5_000 }], ["stop", {}]] as const) {
  for (const phase of PHASES) {
    const e = await editor(`acp-${kind}-${phase.replace("/", "-")}`, options);
    try {
      if (phase === "session/load") await e.run("devin"); // a session to load
      hang(phase);
      const sent = await e.send("devin");
      const asked = await until(() => existsSync(seen) && readFileSync(seen, "utf8").includes(phase + "\n"), 15_000);
      if (kind === "stop") await e.call("/api/chat/stop", {});
      const done = await e.done(sent.nth, kind === "stop" ? 8_000 : 15_000), gone = await gonePids();
      rmSync(mode, { force: true });
      const next = await e.run("devin");
      check(kind === "stop" ? `Stop ends an agent hanging in ${phase} that ignores SIGTERM${WIN ? "" : ", its own child too"}; the next message runs`
        : `no answer to ${phase} within the deadline ends the run naming it, the agent${WIN ? "" : " and its child"} gone; the next message runs`,
        sent.ok && asked && gone && (kind === "stop" ? done?.stopped === true : !!done?.error?.includes(phase) && /New chat|sign/.test(done.error)) && !!next && !next.error, { asked, gone, done, next });
    } finally { rmSync(mode, { force: true }); await e.call("/api/chat/stop", {}).catch(() => {}); await e.close(); }
  }
}
{
  const e = await editor("acp-slow-prompt", { chatSetupMs: 5_000 });
  try {
    writeFileSync(mode, "slow prompt");
    const done = await e.run("devin", 20_000);
    check("the deadline is for setting up only: a prompt answered later than it still finishes", !!done && !done.error && !done.stopped, done);
  } finally { rmSync(mode, { force: true }); await e.close(); }
}

console.log("which model answered");
{
  const piDir = join(tmp, "pi-agent"), settings = join(piDir, "settings.json");
  mkdirSync(piDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = piDir;
  const byDefault = (provider: string, model: string) => writeFileSync(settings, q({ defaultProvider: provider, defaultModel: model }));
  /** one finished assistant message as pi and omp print it; the last of a run stops, the others call a tool */
  const msg = (provider: string, model: string, more: object = {}) => ({ type: "message_end", message: { role: "assistant", provider, model, content: [{ type: "text", text: "ok" }], stopReason: "stop", ...more } });
  const answers = (...lines: object[]) => writeFileSync(refusal, q({ lines: [{ type: "session", id: "p1" }, ...lines, { type: "agent_end" }] }));
  const claudeAnswers = (...models: string[]) => writeFileSync(refusal, q({ lines: [{ type: "system", subtype: "init", session_id: "s1", model: "claude-init[1m]" },
    ...models.map((model) => ({ type: "assistant", message: { model, content: [{ type: "text", text: "ok" }] } })), { type: "result", subtype: "success", session_id: "s1" }] }));
  const ALIAS = { provider: "claude-code", model: "default", resolved: "claude-opus-5" };
  const alias = () => msg("claude-code", "default", { responseModel: "claude-opus-5" });
  byDefault("claude-code", "default");
  const e = await editor("proj-model");
  try {
    const state = async () => (await e.call("/api/chat")).model;
    let seen = 0;
    /** run one message; the model events it added */
    const run = async (cli: string) => { const done = await e.run(cli); const added = e.events.slice(seen).filter((x) => x.kind === "model").map(({ kind: _, ...m }) => m); seen = e.events.length; return { done, added }; };

    answers(alias());
    let r = await run("pi");
    check("pi: the answer's provider and model reach the page, an alias with the model it stands for, and no warning", q(r.added) === q([ALIAS]) && q(await state()) === q({ last: ALIAS }), { r, state: await state() });

    await e.call("/api/chat/reset", {});
    check("  New chat forgets the model", (await state()) === null, await state());

    // the real run of 2026-12-28: 13 model calls of one message, all from zai/glm-5.3, pi's default being claude-code/default
    const zai = { provider: "zai", model: "glm-5.3" }, offDefault = { why: "default", answered: "zai/glm-5.3", usual: "claude-code/default" };
    answers(...Array.from({ length: 12 }, () => msg("zai", "glm-5.3", { stopReason: "toolUse", content: [{ type: "toolCall", name: "codemode", arguments: {} }] })), msg("zai", "glm-5.3"));
    r = await run("pi");
    check("  another provider at the first message: one model event for the run's 13 answers, and a warning naming it and the default", q(r.added) === q([zai]) && q(await state()) === q({ last: zai, warning: offDefault }), { r, state: await state() });
    r = await run("pi");
    check("  the next message from it says the model again and keeps the one warning", q(r.added) === q([zai]) && q((await state()).warning) === q(offDefault), { r, state: await state() });
    const page = await fetch(e.url + "/api/events", { signal: AbortSignal.timeout(10_000) });
    const reader = page.body!.getReader();
    let text = "";
    while (!/event: chatmode\ndata: .*\n\n/.test(text)) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
    await reader.cancel();
    const told = JSON.parse(/event: chatmode\ndata: (.*)\n\n/.exec(text)?.[1] ?? "{}").model;
    check("  a page opened or reconnected later is told the model and the warning", q(told) === q({ last: zai, warning: offDefault }), told);

    answers(alias());
    await run("pi");
    check("  back on the default within the conversation: a warning of the change", q((await state()).warning) === q({ why: "changed", answered: "claude-code/default", usual: "zai/glm-5.3" }), await state());

    await e.call("/api/chat/reset", {});
    answers(alias(), msg("zai", "glm-5.3", { stopReason: "error", content: [], errorMessage: "429" }), alias());
    r = await run("pi");
    check("  one run of several models shows each in order, a refused request's included", q(r.added) === q([ALIAS, zai, ALIAS]) && (await state()).warning?.why === "changed", { r, state: await state() });

    // no default to compare with: shown, warned only when it changes within the conversation
    for (const [what, write] of [["no settings file", () => rmSync(settings, { force: true })], ["settings that are not JSON", () => writeFileSync(settings, "{")], ["settings with no default", () => writeFileSync(settings, "{}")]] as const) {
      write();
      await e.call("/api/chat/reset", {});
      answers(msg("zai", "glm-5.3"));
      r = await run("pi");
      const first = await state();
      answers(msg("openai", "gpt"));
      await run("pi");
      check(`  default unknown (${what}): the model is shown, and only a change is warned of`, q(r.added) === q([zai]) && q(first) === q({ last: zai }) && q((await state()).warning) === q({ why: "changed", answered: "openai/gpt", usual: "zai/glm-5.3" }), { r, first, state: await state() });
    }

    byDefault("claude-code", "default");
    r = await run("omp"); // the stand-in still answers openai/gpt
    check("omp: the model is shown, pi's default is not held against it, and another CLI starts afresh", q(r.added) === q([{ provider: "openai", model: "gpt" }]) && q(await state()) === q({ last: { provider: "openai", model: "gpt" } }), { r, state: await state() });

    claudeAnswers("<synthetic>", "claude-opus-5", "claude-opus-5");
    r = await run("claude");
    check("claude: the model of its messages (no provider), not of its own error reply", q(r.added) === q([{ model: "claude-opus-5" }]) && q(await state()) === q({ last: { model: "claude-opus-5" } }), { r, state: await state() });
    claudeAnswers("claude-sonnet-5");
    await run("claude");
    check("  a change within the conversation is warned of", q((await state()).warning) === q({ why: "changed", answered: "claude-sonnet-5", usual: "claude-opus-5" }), await state());

    rmSync(refusal, { force: true });
    r = await run("devin");
    check("a CLI that reports no model shows none", !!r.done && !r.done.error && !r.added.length && (await state()) === null, { r, state: await state() });
    r = await run("pi");
    check("  nor does pi when its answers name none", !!r.done && !r.added.length && (await state()) === null, { r, state: await state() });
  } finally { rmSync(refusal, { force: true }); delete process.env.PI_CODING_AGENT_DIR; await e.close(); }
}

console.log("the folder taken away mid-run");
{ // a temp cleaner: the run still ends, and the next message gets a new folder
  const e = await editor("proj-swept");
  try {
    writeFileSync(hold, "");
    const up = await e.start("claude"), folder = up ? dirname(recorded().cwd) : "";
    if (up) try { rmSync(folder, { recursive: true, force: true }); } catch { /* Windows keeps a running process's folder: only what is in it goes */ }
    rmSync(hold, { force: true });
    await e.idle();
    const next = await e.run("claude");
    check("a run whose folder was removed still ends, and the next message runs", up && await e.idle() && !!next && !next.error, { next });
  } finally { rmSync(hold, { force: true }); await e.close(); }
}

console.log("the folder taken away between runs");
{ // the next run works in a new folder, where the CLI holds no conversation: it is not asked to resume one
  const e = await editor("proj-resume");
  try {
    const first = await e.run("claude"), folder = dirname(recorded().cwd);
    await e.run("claude");
    const kept = recorded().args.includes("--resume");
    await settled(() => rmSync(folder, { recursive: true, force: true }));
    const next = await e.run("claude"), args: string[] = recorded().args;
    check("after the chat folder was taken away the next message starts a new conversation", !!first && kept && !!next && !next.error && dirname(recorded().cwd) !== folder && !args.includes("--resume"), { kept, args, next });
  } finally { await e.close(); }
}

console.log("the editor interrupted");
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) { // Ctrl-C, a kill or a closed terminal ends `agentcut ui` with no close event. Emitted in the editor's own process, so Windows runs the rows too.
  const dir = join(tmp, `proj-${signal}`), script = join(tmp, `${signal}.ts`);
  api.create(dir, { preset: "square" });
  writeFileSync(hold, ""); rmSync(record, { force: true });
  writeFileSync(script, `import { existsSync } from "node:fs";
Object.defineProperty(process.stdout, "isTTY", { value: true });
const { startUi } = await import(${q(resolve(import.meta.dir, "../src/ui.ts"))});
const ui = await startUi(${q(dir)}, { port: 0 });
await fetch(ui.url + "api/chat", { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ review: false, message: "hi", cli: "claude" }) });
for (let i = 0; i < 500 && !existsSync(${q(record)}); i++) await new Promise((r) => setTimeout(r, 20));
process.emit(${q(signal)}, ${q(signal)});
setTimeout(() => process.exit(9), 5000);
`);
  const r = spawnSync(process.execPath, ["--no-install", "--no-env-file", script], { encoding: "utf8", timeout: 60_000 });
  const rec = existsSync(record) ? recorded() : undefined, folder = rec && dirname(rec.cwd);
  check(`${signal} during a run removes the chat's folder, and the editor still ends by it`, !!folder && !inside(dir, folder) && r.status !== 9 && await until(() => !existsSync(folder), 5_000), { status: r.status, signal: r.signal, folder, left: folder && files(folder), err: r.stderr.slice(-400) });
  rmSync(hold, { force: true });
}

await removeTmp(tmp);
console.log(failures() ? `${failures()} FAILED` : "ALL PASS");
process.exit(failures() ? 1 : 0);
