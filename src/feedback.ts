// Agent feedback loop. Two inputs, one output:
//  1. notes   - agents call report_feedback when something is slow, confusing, missing or broken (deduplicated, counted)
//  2. events  - recorded automatically for every CLI/MCP call: errors, guessed names that don't exist, rejected
//               batches, slow commands, render speed, internal errors
//  -> summary - ranked improvement backlog (+ markdown report) for whoever improves AgentCut next.
// Everything stays on this machine (~/.agentcut/feedback). Disable auto events with AGENTCUT_TELEMETRY=0.
import { readFileSync, renameSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { FEEDBACK_KINDS } from "./feedback-kinds.ts";
import { EditError, similarity } from "./model.ts";
import { notice } from "./notice.ts";
import { own } from "./own.ts";
import { tryLock, withLock } from "./project.ts";
import { appendFile, ensureDir, writeFile } from "./safe-write.ts";
import { VERSION } from "./version.ts";

export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
const SEV_W: Record<string, number> = { low: 1, medium: 2, high: 4, critical: 8 };
const MAX_EVENTS_BYTES = 5 * 1024 * 1024;
// a render judged by speed_x must have run at least this long (wall seconds): a one-frame render took 0.08-0.10 s on a 2024 Apple-silicon Mac
// (bun scripts/ac render --start 0 --end 0.034, 640x360 source, square preset, three runs), and fixed startup cost makes its speed_x meaningless; the floor is about 10x that
const RENDER_FLOOR_S = 1;
// a command slower than this (ms) is flagged; render is judged by speed_x instead
const SLOW_MS: Record<string, number> = { apply: 1500, apply_ops: 1500, add: 1500, set: 1500, info: 500, project_info: 500,
  validate: 500, frame: 1500, preview_frame: 1500, sheet: 5000, contact_sheet: 5000, undo: 500, redo: 500, probe: 1500, probe_media: 1500 };

export const home = () => process.env.AGENTCUT_HOME ?? join(homedir(), ".agentcut");
const dir = () => ensureDir(home(), join(home(), "feedback"));
const notesFile = () => join(dir(), "notes.json");
const eventsFile = () => join(dir(), "events.jsonl"), olderEventsFile = () => join(dir(), "events.1.jsonl");
/** One cross-process lock for the store: the notes read-modify-write, and the events rotation (two processes must not rotate at once). */
const lockFile = () => join(dir(), "lock");
const locked = <T>(fn: () => T, signal?: AbortSignal) => withLock(lockFile(), fn, undefined, signal);
const telemetryOn = () => process.env.AGENTCUT_TELEMETRY !== "0";

const HOME = homedir();
const scrub = (s: unknown, n = 240) => String(s ?? "").split(HOME).join("~").slice(0, n);

// ------------------------------------------------------------------ automatic events
interface Miss { kind: string; guess: string; suggestion?: string }

/** Names the agent guessed that don't exist ("unknown transition 'fade_in'" + "did you mean 'crossfade'?"). */
function extractMisses(err: any): Miss[] {
  const out: Miss[] = [];
  const scan = (msg?: string, hint?: string) => {
    const m = /unknown ([a-z_ ]+?) '([^']+)'/i.exec(msg ?? "") ?? /([a-z_ ]+) '([^']+)' not found/i.exec(msg ?? "");
    if (!m || /^clip|^track|^asset/.test(m[1])) return; // missing ids are state errors, not naming problems
    const s = /did you mean '([^']+)'/.exec(hint ?? "");
    out.push({ kind: m[1].trim(), guess: m[2], suggestion: s?.[1] });
  };
  scan(err?.message, err?.hint);
  for (const i of err?.issues ?? []) scan(i.message, i.hint);
  return out;
}

/** What a finished render records (api.ts render) and the summary's Render section reads. */
export type RenderEvent = { type: "render"; speed_x: number; frames: number; width: number; height: number; workers: number; encoder: string; seconds: number; layers: number; effects: boolean };

export function recordEvent(ev: Record<string, unknown>) {
  if (!telemetryOn()) return;
  try {
    const f = eventsFile(), older = olderEventsFile(), size = (p: string) => statSync(p, { throwIfNoEntry: false })?.size ?? 0;
    // events.jsonl becomes events.1.jsonl (replacing it) past half the cap, so the two hold about the cap. One try, no wait: the lock (two
    // processes must not both rotate; checked again inside it, as another may have rotated meanwhile) or the rename (Windows refuses it while
    // a handle is open or the name is delete pending) refused skips this rotation, and a later event rotates. An append during the rename
    // lands in one file or the other
    const due = () => size(f) > MAX_EVENTS_BYTES / 2;
    let why = "";
    if (due()) try { tryLock(lockFile(), () => { if (due()) renameSync(f, older); }); } catch (e: any) { why = e?.code ?? "error"; }
    // while it cannot rotate (a volume without hard links, a lock that stays held) the file stops at the cap
    if (size(f) >= MAX_EVENTS_BYTES) throw new EditError(`${f} reached ${MAX_EVENTS_BYTES} bytes and could not be rotated (${why})`, "events_full", `check that ${dir()} is on a volume with hard links and that no AgentCut process is stuck holding its lock`);
    // one O_APPEND write, which takes no lock: an event never waits for (or is dropped because of) another process
    appendFile(f, JSON.stringify({ t: new Date().toISOString(), v: VERSION, ...ev }) + "\n", home());
  } catch (e: any) { // feedback must never break the tool: a failure drops the event, but never silently
    notice(`agentcut: event '${ev.type}' was not recorded (${e?.code ?? "error"}: ${e?.message ?? e})`);
  }
}

/** Record one CLI/MCP call from its JSON response; type "job" is a background job's own outcome (listed with the errors, not counted as a call). */
export function recordCall(src: "cli" | "mcp", cmd: string, ms: number, res: any, extra: Record<string, unknown> = {}, type: "call" | "job" = "call") {
  if (!cmd || cmd.startsWith("feedback") || cmd === "report_feedback") return;
  const failed = !!res?.error && res.ok !== true; // ok:true with an error is a requested outcome (cancel_job of a running job); ok:false with no error is a result (validate finding issues)
  const ev: Record<string, unknown> = { type, src, cmd, ms: Math.round(ms), ok: !failed, ...extra };
  if (failed) {
    ev.code = res.error.code;
    ev.msg = scrub(res.error.message);
    const misses = extractMisses(res.error);
    if (misses.length) ev.misses = misses;
    if (res.error.code === "validation_failed") ev.issues = (res.error.issues ?? []).slice(0, 5).map((i: any) => scrub(`${i.path.replace(/\[\d+\]/g, "[]")}: ${i.message}`, 160));
  }
  const thr = own(SLOW_MS, cmd);
  if (thr && ms > thr) ev.slow = true;
  recordEvent(ev);
}

// ------------------------------------------------------------------ notes (from agents)
interface Note {
  id: string; kind: string; title: string; details?: string; area?: string; severity: string; suggestion?: string;
  count: number; first_seen: string; last_seen: string; status: "open" | "resolved" | "wontfix"; examples: string[];
  sources: string[]; versions: string[]; resolution?: string;
}

function loadNotes(): Note[] {
  const file = notesFile();
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e: any) { if (e.code === "ENOENT") return []; throw e; }
  try { return JSON.parse(text); }
  catch (e: any) { throw new EditError(`${file} is not valid JSON: ${e.message}`, "bad_json", `fix or move ${file} before retrying`); }
}
function saveNotes(n: Note[]) {
  writeFile(notesFile(), JSON.stringify(n, null, 1), home());
}
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export async function addNote(input: { kind?: string; title: string; details?: string; area?: string; severity?: string; suggestion?: string; source?: string }, signal?: AbortSignal) {
  const kind = input.kind ?? "friction";
  if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw new EditError(`unknown feedback kind '${kind}'`, "bad_kind", `kinds: ${FEEDBACK_KINDS.join(", ")}`);
  const severity = input.severity ?? (kind === "bug" ? "high" : "medium");
  if (!(SEVERITIES as readonly string[]).includes(severity)) throw new EditError(`unknown severity '${severity}'`, "bad_severity", `severities: ${SEVERITIES.join(", ")}`);
  if (!input.title?.trim()) throw new EditError("feedback needs a short title", "missing_arg", "e.g. title='no way to detach audio from a video clip'");
  return locked(() => {
    const notes = loadNotes();
    const now = new Date().toISOString();
    const t = norm(input.title);
    // merge with an open note of the same kind (and area, if both have one) that says the same thing
    const dup = notes.find((n) => n.status === "open" && n.kind === kind && (!input.area || !n.area || n.area === input.area)
      && (norm(n.title) === t || similarity(norm(n.title), t) >= 0.72));
    const src = input.source ?? "agent";
    if (dup) {
      dup.count++; dup.last_seen = now;
      if (SEV_W[severity] > SEV_W[dup.severity]) dup.severity = severity;
      const ex = scrub(input.details || input.title, 400);
      if (!dup.examples.includes(ex) && dup.examples.length < 6) dup.examples.push(ex);
      if (input.suggestion && !dup.suggestion) dup.suggestion = scrub(input.suggestion, 400);
      if (!dup.sources.includes(src)) dup.sources.push(src);
      if (!dup.versions.includes(VERSION)) dup.versions.push(VERSION);
      saveNotes(notes);
      return { id: dup.id, merged: true, count: dup.count, message: "merged with an existing note (+1)" };
    }
    const id = `fb${(notes.length + 1).toString().padStart(3, "0")}`;
    notes.push({
      id, kind, title: scrub(input.title, 160), details: input.details ? scrub(input.details, 1200) : undefined, area: input.area,
      severity, suggestion: input.suggestion ? scrub(input.suggestion, 600) : undefined, count: 1, first_seen: now, last_seen: now,
      status: "open", examples: input.details ? [scrub(input.details, 400)] : [], sources: [src], versions: [VERSION],
    });
    saveNotes(notes);
    return { id, merged: false, count: 1, message: "recorded - thank you" };
  }, signal);
}

export function listNotes(o: { status?: string; kind?: string } = {}) {
  return loadNotes().filter((n) => (!o.status || o.status === "all" || n.status === o.status) && (!o.kind || n.kind === o.kind))
    .sort((a, b) => score(b) - score(a));
}
const score = (n: Note) => n.count * SEV_W[n.severity] * (n.kind === "bug" ? 2 : 1);

export async function resolveNote(id: string, status: "resolved" | "wontfix" | "open" = "resolved", resolution?: string, signal?: AbortSignal) {
  return locked(() => {
    const notes = loadNotes();
    const n = notes.find((x) => x.id === id);
    if (!n) throw new EditError(`feedback note '${id}' not found`, "not_found", "check the id in the list of notes");
    n.status = status;
    if (resolution) n.resolution = resolution;
    saveNotes(notes);
    return { id, status };
  }, signal);
}

// ------------------------------------------------------------------ summary
/** Both files, read under the store's lock so no rotation moves the newer file into the older one between the two reads. */
async function readEvents(sinceDays?: number, signal?: AbortSignal): Promise<any[]> {
  const cut = sinceDays ? Date.now() - sinceDays * 86400e3 : 0;
  const read = (f: string) => { try { return readFileSync(f, "utf8").split("\n"); } catch (e: any) { if (e?.code === "ENOENT") return []; throw e; } };
  const both = () => [olderEventsFile(), eventsFile()].flatMap(read);
  let reading = false, lines: string[];
  try { lines = await locked(() => { reading = true; return both(); }, signal); }
  catch (e: any) {
    // a store where the lock cannot be made (read-only, no hard links) cannot be rotated either, as rotating takes that lock: read it as it is
    if (reading || e?.code === "locked" || signal?.aborted) throw e;
    lines = both();
  }
  return lines.filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && (!cut || Date.parse(e.t) >= cut));
}
const pct = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

export async function summary(o: { sinceDays?: number; limit?: number; signal?: AbortSignal } = {}) {
  const limit = o.limit ?? 10;
  const ev = await readEvents(o.sinceDays, o.signal);
  const calls = ev.filter((e) => e.type === "call");
  const jobs = ev.filter((e) => e.type === "job"); // a failed background job: an error event for the tables below, not a second call
  const renders: RenderEvent[] = ev.filter((e) => e.type === "render");
  // naming misses -> rename candidates
  const missMap = new Map<string, { kind: string; guess: string; suggestion?: string; count: number }>();
  for (const e of [...calls, ...jobs]) for (const m of e.misses ?? []) {
    const k = `${m.kind}|${m.guess}`;
    const cur = missMap.get(k) ?? { ...m, count: 0 };
    cur.count++; cur.suggestion ??= m.suggestion;
    missMap.set(k, cur);
  }
  const misses = [...missMap.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  // errors by code
  const errMap = new Map<string, { code: string; count: number; example: string; cmds: Set<string> }>();
  for (const e of [...calls.filter((x) => !x.ok), ...jobs]) {
    const cur = errMap.get(e.code) ?? { code: e.code, count: 0, example: e.msg, cmds: new Set<string>() };
    cur.count++; cur.cmds.add(e.cmd);
    errMap.set(e.code, cur);
  }
  const errors = [...errMap.values()].sort((a, b) => b.count - a.count).slice(0, limit).map((x) => ({ ...x, cmds: [...x.cmds] }));
  const internal = errors.filter((x) => x.code === "internal");
  // rejected batches: which validation messages agents keep hitting
  const rejMap = new Map<string, number>();
  for (const e of [...calls, ...jobs]) for (const i of e.issues ?? []) rejMap.set(i, (rejMap.get(i) ?? 0) + 1);
  const rejections = [...rejMap].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([issue, count]) => ({ issue, count }));
  // latency per command
  const byCmd = new Map<string, number[]>();
  for (const e of calls) { const a = byCmd.get(e.cmd) ?? []; a.push(e.ms); byCmd.set(e.cmd, a); }
  const latency = [...byCmd].map(([cmd, xs]) => ({ cmd, calls: xs.length, p50_ms: pct(xs, 0.5), p95_ms: pct(xs, 0.95), max_ms: Math.max(...xs), slow: calls.filter((e) => e.cmd === cmd && e.slow).length }))
    .sort((a, b) => b.calls - a.calls);
  const judged = renders.filter((r) => r.speed_x > 0 && r.seconds >= RENDER_FLOOR_S);
  const renderPerf = renders.length ? {
    renders: renders.length, speed_x_p50: judged.length ? +pct(judged.map((r) => r.speed_x), 0.5).toFixed(2) : null, speed_x_min: judged.length ? +Math.min(...judged.map((r) => r.speed_x)).toFixed(2) : null,
    slow_renders: judged.filter((r) => r.speed_x < 0.5).length,
    slowest: [...judged].sort((a, b) => a.speed_x - b.speed_x).slice(0, 3).map((r) => ({ speed_x: r.speed_x, frames: r.frames, size: `${r.width}x${r.height}`, workers: r.workers, encoder: r.encoder, layers: r.layers })),
  } : null;
  const usage: Record<string, number> = {};
  for (const e of calls) for (const op of e.ops ?? []) usage[op] = (usage[op] ?? 0) + 1;
  const notes = listNotes({ status: "open" });
  // ranked recommendations
  const rec: { priority: number; text: string; evidence: string }[] = [];
  for (const x of internal) rec.push({ priority: 100 + x.count, text: `Fix internal error: ${x.example}`, evidence: `${x.count}x in ${x.cmds.join(", ")}` });
  for (const n of notes) rec.push({ priority: score(n) * 5, text: `[${n.kind}/${n.severity}] ${n.title}${n.suggestion ? ` - suggested: ${n.suggestion}` : ""}`, evidence: `${n.id}, reported ${n.count}x` });
  for (const m of misses) if (m.count >= 2) rec.push({ priority: 10 * m.count, evidence: `${m.count} failed calls`, text: / format$/.test(m.kind) // a format is not a name: an alias cannot make an unsupported one work
    ? `Agents ask for unsupported ${m.kind} '${m.guess}': support it or point the docs and hint at the supported ones`
    : `Agents guess ${m.kind} '${m.guess}'${m.suggestion ? ` (meant '${m.suggestion}')` : ""}: rename it, or name it in the hint and docs` });
  for (const r of rejections) if (r.count >= 3) rec.push({ priority: 4 * r.count, text: `Frequent rejected batch: ${r.issue} - clarify docs/defaults or accept this input`, evidence: `${r.count}x` });
  for (const l of latency) if (l.slow >= 2 || (own(SLOW_MS, l.cmd) && l.p95_ms > SLOW_MS[l.cmd])) rec.push({ priority: 6 * l.slow + 5, text: `Speed up '${l.cmd}': p95 ${l.p95_ms} ms`, evidence: `${l.slow}/${l.calls} calls over ${own(SLOW_MS, l.cmd) ?? "?"} ms` });
  if (renderPerf?.slow_renders) rec.push({ priority: 8 * renderPerf.slow_renders, text: `Render slower than 0.5x realtime in ${renderPerf.slow_renders} job(s)`, evidence: JSON.stringify(renderPerf.slowest[0]) });
  rec.sort((a, b) => b.priority - a.priority);
  return {
    store: dir(), telemetry: telemetryOn(), events: ev.length, calls: calls.length,
    error_rate: calls.length ? +((calls.filter((e) => !e.ok).length + jobs.length) / calls.length).toFixed(3) : 0, // every failed job has its starting call in the denominator
    recommendations: rec.slice(0, limit * 2).map(({ text, evidence }) => ({ text, evidence })),
    open_notes: notes.slice(0, limit).map(({ id, kind, severity, title, count, area, suggestion }) => ({ id, kind, severity, title, count, area, suggestion })),
    naming_misses: misses, errors, rejections, latency: latency.slice(0, limit), render: renderPerf,
    op_usage: Object.fromEntries(Object.entries(usage).sort((a, b) => b[1] - a[1]).slice(0, 20)),
  };
}

export function summaryMarkdown(s: Awaited<ReturnType<typeof summary>>): string {
  const L = [`# AgentCut improvement backlog`, ``, `Generated ${new Date().toISOString()} by AgentCut ${VERSION} on ${platform()} from ${s.calls} recorded calls (error rate ${(s.error_rate * 100).toFixed(1)}%) and ${s.open_notes.length} open agent notes.`, ``, `## Do next (ranked)`];
  s.recommendations.forEach((r, i) => L.push(`${i + 1}. ${r.text}  _(${r.evidence})_`));
  if (!s.recommendations.length) L.push("_Nothing yet - keep using AgentCut and report friction with report_feedback._");
  if (s.open_notes.length) { L.push("", "## Open agent notes", "| id | kind | sev | count | title |", "|---|---|---|---|---|"); for (const n of s.open_notes) L.push(`| ${n.id} | ${n.kind} | ${n.severity} | ${n.count} | ${n.title} |`); }
  if (s.naming_misses.length) { L.push("", "## Names agents guessed", "| kind | guessed | meant | count |", "|---|---|---|---|"); for (const m of s.naming_misses) L.push(`| ${m.kind} | \`${m.guess}\` | ${m.suggestion ? `\`${m.suggestion}\`` : "?"} | ${m.count} |`); }
  if (s.errors.length) { L.push("", "## Errors by code", "| code | count | commands | example |", "|---|---|---|---|"); for (const e of s.errors) L.push(`| ${e.code} | ${e.count} | ${e.cmds.join(", ")} | ${e.example?.replace(/\|/g, "\\|")} |`); }
  if (s.latency.length) { L.push("", "## Latency", "| command | calls | p50 ms | p95 ms | max ms | slow |", "|---|---|---|---|---|---|"); for (const l of s.latency) L.push(`| ${l.cmd} | ${l.calls} | ${l.p50_ms} | ${l.p95_ms} | ${l.max_ms} | ${l.slow} |`); }
  if (s.render) L.push("", "## Render", `${s.render.renders} renders, speed p50 ${s.render.speed_x_p50 ?? "-"}x realtime, min ${s.render.speed_x_min ?? "-"}x, ${s.render.slow_renders} under 0.5x.`);
  return L.join("\n") + "\n";
}

export const FEEDBACK_GUIDE = `Whenever AgentCut slows you down - a name you guessed that does not exist, a feature you had to work around,
something slow, unclear docs, an error you could not fix from its hint, or output that looked wrong - call
report_feedback once (CLI: agentcut feedback add kind=... title=...) with a short title, what you expected and, if you
have one, a suggestion. Duplicates are merged and counted, so reporting the same thing again is useful.
Errors, guessed names and slow calls are logged automatically; your note adds the WHY.`;
