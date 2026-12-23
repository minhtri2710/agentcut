// sha256 of a file's bytes: the one reader and memo behind vision cache keys and the duplicate, review and package checks. A file of any size is read
// with the event loop free. Synchronous code (the op engine, what gets a timeline ready to draw) never reads: it asks the memo (hashOf), and a miss
// throws NeedsHash, which the async caller around it (withHashes, ops.ts opSteps, cache.ts prune) answers by hashing the file and running it again.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { fileStamp } from "./file-stamp.ts";
import { EditError } from "./model.ts";

/** A hash and the version of the file it was read from (fileStamp; null when the file cannot be stat'ed, which is never memoized) */
export type Hashed = { stamp: string | null; sha: string };
const memo = new Map<string, Hashed>(), MEMO_MAX = 512; // by path, the least recently used goes first
/** the reads now running, by path and version: callers of the same one share it, and it stops when the last of them gives up */
const reading = new Map<string, { done: Promise<Hashed>; stop: AbortController; waiting: number }>();
/** a file that changes while it is read is read again, this many times in all */
const READS = 3;

/** Thrown where a hash is needed and no read is allowed. Not an EditError: it never leaves the async caller that answers it. */
export class NeedsHash extends Error {
  constructor(readonly paths: string[]) { super(`internal: ${paths.join(", ")} must be hashed first (withHashes)`); }
}

async function read(path: string, signal: AbortSignal): Promise<Hashed> {
  const buf = Buffer.alloc(1 << 20);
  for (let i = 0; i < READS; i++) {
    const stamp = fileStamp(path), hash = createHash("sha256"), file = await open(path, "r");
    try {
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        hash.update(buf.subarray(0, bytesRead));
      }
    } finally { await file.close(); }
    if (fileStamp(path) !== stamp) continue; // these may be the bytes of no one version
    const got = { stamp, sha: hash.digest("hex") };
    memo.delete(path);
    if (stamp !== null) memo.set(path, got);
    if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
    return got;
  }
  throw changed(path);
}
export const changed = (path: string) => new EditError(`${path} changed while it was read`, "conflict", "wait until nothing writes the file, then try again");

function recall(path: string, stamp: string | null): Hashed | undefined {
  const hit = memo.get(path);
  if (!hit || hit.stamp !== stamp) return undefined;
  memo.delete(path);
  memo.set(path, hit);
  return hit;
}

/** The hash of the file at `path` as it is now. fresh: read the bytes even when the memo has this version (a check that must not rest on a stamp).
 *  An abort ends this call with signal.reason; the read goes on while another caller waits for it. */
export async function hashFile(path: string, signal?: AbortSignal, fresh = false): Promise<Hashed> {
  signal?.throwIfAborted();
  const stamp = fileStamp(path), hit = fresh ? undefined : recall(path, stamp);
  if (hit) return hit;
  const key = `${stamp}\0${path}`;
  let r = reading.get(key);
  if (!r || fresh) { // a fresh check reads for itself: a read already running started before it
    const stop = new AbortController();
    const made = { stop, waiting: 0, done: read(path, stop.signal).finally(() => { if (reading.get(key) === made) reading.delete(key); }) };
    reading.set(key, (r = made));
  }
  r.waiting++;
  let leave = () => {};
  const left = new Promise<null>((ok) => { leave = () => ok(null); });
  signal?.addEventListener("abort", leave, { once: true });
  try {
    const got = await Promise.race([r.done, left]);
    if (got) return got;
    if (r.waiting === 1) { // nobody else wants it: stop the read, and end once the file is closed
      if (reading.get(key) === r) reading.delete(key);
      r.stop.abort();
      await r.done.catch(() => {});
    }
    throw signal!.reason;
  } finally { r.waiting--; signal?.removeEventListener("abort", leave); }
}

/** the hashes of the hashScope now running synchronous code: they stay with their caller however many files the memo has since taken */
let held: Map<string, Hashed> | undefined;

/** The memoized hash, for synchronous code: never reads the file's bytes. */
export function hashOf(path: string): string {
  const stamp = fileStamp(path), had = held?.get(path), hit = had && had.stamp === stamp ? had : recall(path, stamp);
  if (!hit) throw new NeedsHash([path]);
  return hit.sha;
}

/** f of every item; the files all of them miss are named in one NeedsHash, so one pass finds them */
export function eachHashed<T, R>(items: T[], f: (item: T) => R): R[] {
  const missing = new Set<string>(), out: R[] = [];
  for (const item of items) {
    try { out.push(f(item)); }
    catch (e) { if (!(e instanceof NeedsHash)) throw e; for (const p of e.paths) missing.add(p); }
  }
  if (missing.size) throw new NeedsHash([...missing]);
  return out;
}

export type HashScope = ReturnType<typeof hashScope>;
/** run: synchronous code that may ask for hashes; add: hash what it missed, then run it again. */
export function hashScope(signal?: AbortSignal) {
  const got = new Map<string, Hashed>(), tries = new Map<string, number>();
  return {
    run<T>(f: () => T): T {
      const was = held;
      held = got;
      try { return f(); } finally { held = was; }
    },
    async add(e: NeedsHash) {
      for (const path of e.paths) {
        const n = (tries.get(path) ?? 0) + 1;
        if (n > READS) throw changed(path); // rewritten again and again between its hash and its use
        tries.set(path, n);
        got.set(path, await hashFile(path, signal));
      }
    },
  };
}

/** f(), with every file it asks for hashed first. f runs again from the start after each miss: what it read before is read again, and it must change
 *  nothing before it asks. What must follow the result with no await between (holding the files it names) goes inside f. */
export async function withHashes<T>(f: () => T, signal?: AbortSignal): Promise<T> {
  const hashes = hashScope(signal);
  for (;;) {
    try { return hashes.run(f); }
    catch (e) { if (!(e instanceof NeedsHash)) throw e; await hashes.add(e); }
  }
}
