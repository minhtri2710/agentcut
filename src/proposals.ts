import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { home } from "./feedback.ts";
import { clipDur, clipStart, EditError, iterClips, linkedAudio, parseTime, refuseUnknown, resolve, round6, type Clip, type Dict, type Timeline } from "./model.ts";
import type { Project } from "./project.ts";
import { checkDir, ensureDir, writeFile } from "./safe-write.ts";

type Anchor = { src: string; identity: string; start: number; end: number; type: string; speed: number; track: string; head: number; tail: number; peers: string[] };
type Input = { label: string; saved_s: number; ops: Dict[] };
type Item = Input & { id: string; anchor?: Anchor; verdict?: "accepted" | "skipped" | "stale"; by?: string; accepted_revision?: number };
export type Proposal = { id: string; summary: string; author: string; base_revision: number; created_at: number; items: Item[]; request_id?: string; result?: Dict };
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid = (message: string, hint: string) => new EditError(message, "bad_request", hint);
const notPending = () => new EditError("one or more items are no longer pending", "proposal_conflict", "reload proposal_list and select only pending items");
const folder = (p: Project) => join(p.root, ".agentcut", "proposals");
export const proposalWatchPath = folder;
const path = (p: Project, id: string) => join(folder(p), id + ".json");

function read<T>(file: string): T | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new EditError("proposal store entry is not a regular file", "unsafe_path", "remove the link or directory from the proposal store");
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (e: any) { throw new EditError(`cannot read ${file}: ${e.message}`, "bad_json", "restore the proposal store file or move it out of the store"); }
}

function list<T>(base: string, dir: string) {
  checkDir(base, dir);
  try { return readdirSync(dir).filter((f) => f.endsWith(".json") && ID.test(f.slice(0, -5))).flatMap((f) => read<T>(join(dir, f)) ?? []); }
  catch (e: any) { if (e.code === "ENOENT") return []; throw e; }
}
export const proposals = (p: Project) => list<Proposal>(p.root, folder(p)).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
export function proposal(p: Project, id: string) {
  if (typeof id !== "string" || !ID.test(id)) throw invalid("invalid proposal id", "use the id from proposal_list");
  checkDir(p.root, folder(p));
  const row = read<Proposal>(path(p, id));
  if (!row) throw new EditError(`proposal '${id}' not found`, "not_found", "use the id from proposal_list");
  return row;
}
export function store(p: Project, row: Proposal) {
  ensureDir(p.root, folder(p));
  writeFile(path(p, row.id), JSON.stringify(row), p.root);
}
export const guardedId = (id: string) => {
  const h = createHash("sha256").update(id).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
function guardedReplay(p: Project, id: string) {
  checkDir(p.root, folder(p));
  const row = read<Proposal>(path(p, guardedId(id)));
  return row?.request_id === id ? row.result : undefined;
}
export const idempotentResult = (p: Project, id: string) => p.replay(id) ?? guardedReplay(p, id);

export function text(v: unknown, name: string) {
  if (typeof v !== "string" || !v.trim() || v.length > 500) throw invalid(`${name} must be 1–500 characters`, `pass a short ${name}`);
  return v.trim();
}
export function inputs(value: unknown): Input[] {
  if (!Array.isArray(value) || !value.length) throw invalid("items must be a non-empty array", "pass [{label, saved_s, ops}]");
  return value.map((v, i) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid(`invalid item ${i + 1}`, "each item is {label, saved_s, ops}");
    refuseUnknown(Object.keys(v), ["label", "saved_s", "ops"], `items[${i}]`);
    if (!Number.isFinite(v.saved_s) || v.saved_s < 0 || !Array.isArray(v.ops) || !v.ops.length)
      throw invalid(`invalid item ${i + 1}`, "use saved_s >= 0 and a non-empty ops array");
    return { label: text(v.label, "label"), saved_s: v.saved_s, ops: v.ops };
  });
}

function sourcePath(p: Project, tl: Timeline, c: Clip) {
  return c.asset && Object.hasOwn(tl.assets, c.asset) ? p.abs(tl.assets[c.asset].path) : undefined;
}
function fileIdentity(src: string) {
  const st = statSync(src, { throwIfNoEntry: false });
  if (st?.isFile()) return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
}
function plainMedia(c: Clip) {
  return !c.reverse && !c.freeze && !c.loop && !c.keyframes?.speed;
}
function anchor(p: Project, tl: Timeline, ops: Dict[]): Anchor | undefined {
  const [op] = ops;
  if (ops.length !== 1 || op.op !== "remove_range") return;
  const clips = [...iterClips(tl)], hit = clips.find(([, , , c]) => c.id === op.id);
  if (!hit) return;
  const [track, , , clip] = hit;
  const src = sourcePath(p, tl, clip), identity = src && fileIdentity(src);
  if (!src || !identity || !plainMedia(clip)) return;
  const speed = Number(clip.speed ?? 1);
  const offset = (t: unknown) => {
    if (typeof t === "string" && /^end\b/i.test(t.trim())) return NaN;
    return round6(parseTime(clip.in ?? 0) + (parseTime(t) - clipStart(clip)) * speed);
  };
  const start = offset(op.start), end = offset(op.end);
  const head = parseTime(clip.in ?? 0), tail = head + clipDur(clip) * speed;
  if (Number.isFinite(start) && Number.isFinite(end)) return {
    src, identity, speed, type: clip.type, start, end, track: track.id, head, tail,
    peers: clips.filter(([, , , c]) => c.id !== clip.id && c.asset === clip.asset && c.type === clip.type).map(([, , , c]) => c.id),
  };
}
export function build(p: Project, tl: Timeline, summary: string, author: string, items: Input[], id: string = randomUUID()): Proposal {
  resolve(tl);
  return { id, summary, author, base_revision: tl.revision, created_at: Date.now(), items: items.map((item, i) => {
    const cut = anchor(p, tl, item.ops);
    return { ...item, id: String(i + 1), ...(cut && { anchor: cut }) };
  }) };
}

export function select(row: Proposal, ids: unknown) {
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length))
    throw invalid("items must be a non-empty list of unique item ids", "omit items to select all pending items");
  const selected = row.items.filter((i) => ids === undefined ? !i.verdict : ids.includes(i.id));
  if (ids !== undefined && (ids.length !== selected.length || selected.some((i) => i.verdict))) throw notPending();
  return selected;
}

function cutIndex(p: Project, tl: Timeline) {
  const byClip = new Map<string, Clip>(), bySource = new Map<string, { clip: Clip; track: string; locked: boolean }[]>(), files = new Map<string, string | undefined>();
  for (const [tr, , , clip] of iterClips(tl)) {
    byClip.set(clip.id, clip);
    const src = sourcePath(p, tl, clip);
    if (!src || !plainMedia(clip)) continue;
    const hit = { clip, track: tr.id, locked: !!tr.locked }, prior = bySource.get(src);
    if (prior) prior.push(hit); else bySource.set(src, [hit]);
  }
  const identity = (src: string) => {
    if (!files.has(src)) files.set(src, fileIdentity(src));
    return files.get(src);
  };
  return { byClip, bySource, identity };
}

function sourceCut(c: Clip, a: Anchor, head: number, tail: number): Dict | undefined {
  if (a.start < head - 1e-6 || a.end > tail + 1e-6 || (a.start <= head + 1e-3 && a.end >= tail - 1e-3)) return;
  return { op: "remove_range", id: c.id, start: round6(clipStart(c) + (a.start - head) / a.speed), end: round6(clipStart(c) + (a.end - head) / a.speed) };
}

function range(tl: Timeline, row: Proposal, item: Item, index: ReturnType<typeof cutIndex>) {
  const a = item.anchor;
  if (!a || index.identity(a.src) !== a.identity) return;
  const original = item.ops[0].id;
  let lastAccepted = -1;
  const accepted = row.base_revision === tl.revision ? [] : row.items.flatMap((i) => {
    const cut = i.anchor;
    if (i.verdict !== "accepted" || i.ops[0].id !== original || cut?.identity !== a.identity || cut.src !== a.src ||
      cut.speed !== a.speed || cut.track !== a.track || cut.head !== a.head || cut.tail !== a.tail) return [];
    lastAccepted = Math.max(lastAccepted, i.accepted_revision ?? -1);
    return [cut];
  });
  // A later save can replace a survivor while preserving its ID and source span.
  if (accepted.length && lastAccepted !== tl.revision) return;
  // Split durations and source offsets round separately; bound their combined error by one frame in source time.
  const eps = Math.min(a.speed / tl.settings.fps, (1 + a.speed) * 1e-6);
  const candidates = (index.bySource.get(a.src) ?? []).flatMap(({ clip: c, track, locked }) => {
    const speed = Number(c.speed ?? 1);
    if (speed !== a.speed || c.type !== a.type) return [];
    const head = parseTime(c.in ?? 0), tail = head + clipDur(c) * speed;
    return [{ c, track, locked, head, tail }];
  });
  const same = candidates.find(({ c }) => c.id === original);
  if (!same) return;
  let pieces = [same];
  if (row.base_revision !== tl.revision && (Math.abs(same.head - a.head) > eps || Math.abs(same.tail - a.tail) > eps)) {
    pieces = candidates.filter(({ c, track, head, tail }) => !a.peers.includes(c.id) && track === a.track && head >= a.head - eps && tail <= a.tail + eps)
      .sort((l, r) => l.head - r.head);
    accepted.sort((l, r) => l.start - r.start);
    const isReviewedGap = (from: number, to: number) => {
      for (const cut of accepted) {
        if (Math.abs(cut.start - from) > eps) continue;
        from = cut.end;
        if (Math.abs(from - to) <= eps) return true;
        if (from > to) return false;
      }
      return false;
    };
    if (pieces.length < 2 || pieces[0] !== same || Math.abs(same.head - a.head) > eps || Math.abs(pieces.at(-1)!.tail - a.tail) > eps ||
      pieces.some((piece, i) => i > 0 && Math.abs(piece.head - pieces[i - 1].tail) > eps && !isReviewedGap(pieces[i - 1].tail, piece.head))) return;
  }
  const hits = pieces.flatMap(({ c, locked, head, tail }) => {
    if (locked) return [];
    if (row.base_revision !== tl.revision && (c.attach_to || linkedAudio(tl, c).length)) return [];
    return sourceCut(c, a, head, tail) ?? [];
  });
  if (hits.length === 1) return hits[0];
}

export function plan(p: Project, tl: Timeline, row: Proposal, selected: Item[]) {
  resolve(tl);
  const index = cutIndex(p, tl);
  const accepted: string[] = [], stale: string[] = [];
  const ops: Dict[] = [];
  const anchored = new Map<Dict, Anchor>();
  let cutsOnly = true;
  for (const i of selected) {
    const cut = i.anchor && range(tl, row, i, index);
    if (cut) { ops.push(cut); anchored.set(cut, i.anchor!); accepted.push(i.id); }
    else if (!i.anchor && row.base_revision === tl.revision) { cutsOnly = false; ops.push(...i.ops); accepted.push(i.id); }
    else stale.push(i.id);
  }
  const prepare = (op: Dict, work: Timeline) => {
    const a = anchored.get(op);
    if (!a) return op;
    resolve(work);
    for (const [tr, , , c] of iterClips(work)) {
      if (c.id !== op.id) continue;
      if (!tr.locked && c.type === a.type && plainMedia(c) && Number(c.speed ?? 1) === a.speed && sourcePath(p, work, c) === a.src) {
        const head = parseTime(c.in ?? 0), cut = sourceCut(c, a, head, head + clipDur(c) * a.speed);
        if (cut) return cut;
      }
      break;
    }
    throw new EditError(`another selected edit changed the cut target '${op.id}'`, "proposal_conflict", "accept fewer items, then review the remaining cuts again");
  };
  return { accepted, stale, ops: cutsOnly ? ops.sort((a, b) => b.start - a.start) : ops, prepare: anchored.size ? prepare : undefined };
}

function previews(clips: Map<string, Clip>, ops: Dict[]) {
  return ops.flatMap((op) => {
    const c = clips.get(op.id);
    if (!c) return [];
    const lo = clipStart(c), hi = lo + clipDur(c);
    const time = (v: unknown) => typeof v === "string" && /^end\b/i.test(v.trim()) ? NaN : parseTime(v);
    let start: number, end: number;
    if (op.op === "remove_range") { start = time(op.start); end = time(op.end); }
    else if (op.op === "split_clip" || op.op === "freeze_frame") { start = end = time(op.at); }
    else if (op.op === "remove_clip" || op.op === "ripple_delete") { start = lo; end = hi; }
    else return [];
    return start >= lo - 1e-3 && end <= hi + 1e-3 ? [{ start, end, clip: c.id }] : [];
  });
}

export function listing(p: Project, tl: Timeline) {
  const rows = proposals(p);
  if (!rows.length) return [];
  resolve(tl);
  const index = cutIndex(p, tl);
  return rows.map(({ request_id: _id, result: _result, ...row }) => ({ ...row, items: row.items.map((i): Item & { previews?: ReturnType<typeof previews>; stale?: boolean } => {
    if (i.verdict) return i;
    const cut = i.anchor && range(tl, row, i, index);
    if (cut) return { ...i, previews: previews(index.byClip, [cut]) };
    if (i.anchor || row.base_revision !== tl.revision) return { ...i, stale: true };
    return { ...i, previews: previews(index.byClip, i.ops) };
  }) }));
}

export function verdicts(p: Project, row: Proposal, selected: Item[], accepted: string[], stale: string[], author: string, acceptedRevision?: number) {
  const current = proposal(p, row.id);
  select(current, selected.map((i) => i.id));
  const items = current.items.map((i): Item => {
    if (!selected.some((x) => x.id === i.id)) return i;
    if (accepted.includes(i.id)) return { ...i, by: author, verdict: "accepted", ...(i.anchor && { accepted_revision: acceptedRevision }) };
    return { ...i, by: author, verdict: stale.includes(i.id) ? "stale" : "skipped" };
  });
  store(p, { ...current, items });
  return () => store(p, current);
}

type Lesson = Pick<Item, "label" | "saved_s" | "anchor" | "verdict" | "by"> & { item: string; project: string; proposal: string; summary: string };
const lessonsDir = (base: string) => join(base, "proposal-lessons");
export const lessons = () => { const base = home(); return list<Lesson[]>(base, lessonsDir(base)).flat(); };
export function learn(p: Project, id: string) {
  try {
    const row = proposal(p, id), base = home(), dir = ensureDir(base, lessonsDir(base));
    const records: Lesson[] = row.items.flatMap(({ id: item, label, saved_s, anchor, verdict, by }) =>
      verdict === "accepted" || verdict === "skipped" ? [{ project: p.root, proposal: row.id, summary: row.summary, item, label, saved_s, anchor, verdict, by }] : []);
    if (records.length) writeFile(join(dir, id + ".json"), JSON.stringify(records), base);
    return {};
  } catch (e: any) { return { lesson_warning: e.message }; }
}
