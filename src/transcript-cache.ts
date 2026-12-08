import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CWord } from "./captions.ts";
import { checkDir, writeFile } from "./safe-write.ts";

interface Transcript { language: string; words: CWord[] }

export function transcriptFiles(root: string, path: string, language?: string) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) return;
  const dir = join(root, "previews", "ui", "transcripts");
  const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 24);
  const key = JSON.stringify([path, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]);
  const exact = join(dir, hash(key + (language ?? "")) + ".json");
  const latest = join(root, ".agentcut", "cache", "transcript-" + hash(key) + ".json");
  return { exact, latest, explicit: !!language };
}

function read(root: string, file: string): unknown {
  try {
    checkDir(root, dirname(file));
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch { return undefined; }
}

export function loadTranscript(root: string, file: string): Transcript | undefined {
  const x = read(root, file) as Partial<Transcript> | undefined;
  if (typeof x?.language === "string" && Array.isArray(x.words) && x.words.every((w) =>
    typeof w?.text === "string" && Number.isFinite(w.start) && Number.isFinite(w.end) && w.start >= 0 && w.end >= w.start)) return x as Transcript;
}

export function latestTranscript(root: string, source: string) {
  const files = transcriptFiles(root, source);
  if (!files) return;
  const exact = loadTranscript(root, files.exact);
  if (exact) return exact;
  const latest = read(root, files.latest);
  if (typeof latest === "string" && /^[a-f0-9]{24}\.json$/.test(latest)) return loadTranscript(root, join(dirname(files.exact), latest));
}

export function saveTranscript(root: string, files: NonNullable<ReturnType<typeof transcriptFiles>>, out: Transcript) {
  writeFile(files.exact, JSON.stringify(out), root);
  if (files.explicit) writeFile(files.latest, JSON.stringify(basename(files.exact)), root);
}
