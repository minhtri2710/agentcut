// A file's version from its metadata alone: inode, size, and the modification and change times in nanoseconds. Not the device number: the system may
// number a removable or network volume anew each time it is mounted, although no file on it changed. So a stamp does not name a file: every key and
// comparison that uses one holds the path too.
// A file rewritten in place whose mtime was set back is told by its change time, which the system sets from its own clock when the file is written. That clock has a
// granularity (a tick of about 16 ms on NTFS), so a rewrite that keeps the size, the mtime and the inode and lands in the same tick as the last
// change to the file has the same stamp: stat alone cannot see it. Accepted: the stamp keys caches of media files, whose rewriters change the size
// or the mtime, and telling such a rewrite would take a read of the bytes on every stamp. A stat per file, never a read of its bytes. Imports node:
// and types only, so any module may use it.
import { type BigIntStats, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type * as M from "./model.ts";
import type { Project } from "./project.ts";

export const stampOf = (st: BigIntStats) => `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

/** The version of the file at `path`; null when it cannot be stat'ed (missing, or refused). */
export function fileStamp(path: string): string | null {
  try { const st = statSync(path, { bigint: true, throwIfNoEntry: false }); return st ? stampOf(st) : null; } catch { return null; }
}

/** The version of every absolute path in `value` and of `more`, one line each, sorted: a changed, added or missing file changes it. */
export function fileStamps(value: unknown, more: string[] = []): string {
  const paths = new Set<string>(more);
  const walk = (x: unknown) => {
    if (typeof x === "string") { if (isAbsolute(x)) paths.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(value);
  return [...paths].sort().map((path) => `${path}|${fileStamp(path) ?? "missing"}`).join("\n");
}

/** The versions of the files a timeline draws and plays: its assets', fonts', subtitles' and LUTs' (relative ones made absolute by Project.absolutized). */
export const timelineStamps = (p: Project, tl: M.Timeline) => fileStamps(p.absolutized(tl));
