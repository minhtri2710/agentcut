import { dirname, join } from "node:path";
import type { Finding, ReviewOpts } from "./inspect.ts";
import { EditError, type Timeline } from "./model.ts";
import { withLock } from "./project.ts";
import { readReviewFile, reviewDigest, writeReviewFile } from "./review-visual.ts";
import { ensureDir, notWritable } from "./safe-write.ts";

interface Record { revision: number; config: string; findings: Finding[] }

function captionKeys(f: Finding, live?: Set<string>) {
  return f.caption_page_key && live?.has(f.caption_page_key) ? [f.caption_page_key] : f.caption_page_words;
}

function matches(a: Finding, b: Finding, tolerance: number, live?: Set<string>) {
  if (a.type !== b.type || a.id !== b.id) return false;
  if (a.type === "low_text_contrast" && a.caption_page_words && b.caption_page_words)
    return captionKeys(b, live)!.some((key) => key === a.caption_page_key || a.caption_page_words!.includes(key));
  if (a.type === "text_over_face" && a.picture_id && b.picture_id && a.picture_id !== b.picture_id) return false;
  if (a.type.startsWith("validation_") && a.message !== b.message) return false;
  if (a.id && ["text_unsafe", "text_too_short", "shot_too_short", "shot_too_long", "cut_off_beat", "low_text_contrast"].includes(a.type)) return true;
  return Math.min(a.end ?? a.t, b.end ?? b.t) >= Math.max(a.t, b.t) - tolerance;
}

export function rememberReview(tl: Timeline, root: string, o: ReviewOpts, findings: Finding[], contrast: Map<string, Set<string> | null>,
  visibleCaptionWords: Map<string, Set<string>>, pacing: Set<string>, uncheckedFaces: Map<string, Set<string>>) {
  const config = reviewDigest([o.beats ?? null, o.minShot ?? 0.4, o.maxShot ?? (tl.settings.height > tl.settings.width ? 6 : 12), o.cps ?? 15, o.black !== false, o.contrast !== false]);
  const file = join(root, ".agentcut", "review", "history-v1.json");
  const load = () => {
    const stored = readReviewFile<Record[]>(root, file);
    return Array.isArray(stored) ? stored.filter((r) => Number.isSafeInteger(r?.revision) && typeof r.config === "string" && Array.isArray(r.findings)) : [];
  };
  const records = load();
  const same = records.find((r) => r.revision === tl.revision && r.config === config);
  const previous = records.find((r) => r.revision < tl.revision && r.config === config) ?? same;
  const diff = { previous_revision: previous?.revision ?? null, new: [] as Finding[], resolved: [] as Finding[], unchanged: [] as Finding[], not_compared: [] as Finding[] };
  const prior = [...previous?.findings ?? []];
  const tolerance = 1.5 / Number(tl.settings.fps);
  for (const f of findings) {
    let match = -1;
    const live = f.id ? visibleCaptionWords.get(f.id) : undefined;
    for (let i = 0; i < prior.length; i++) if (matches(f, prior[i], tolerance, live) && (match < 0 || Math.abs(prior[i].t - f.t) < Math.abs(prior[match].t - f.t))) match = i;
    if (match < 0) diff.new.push(f);
    else { prior.splice(match, 1); diff.unchanged.push(f); }
  }
  const existing = new Set(tl.tracks.flatMap((tr) => tr.clips.map((c) => c.id)));
  for (const f of prior) {
    const checked = f.id ? contrast.get(f.id) : undefined;
    const live = f.id ? visibleCaptionWords.get(f.id) : undefined;
    const surviving = live && captionKeys(f, live)?.filter((word) => live.has(word));
    const insufficient = f.id && existing.has(f.id) && (f.type === "low_text_contrast"
      ? checked !== null && !surviving?.every((word) => checked?.has(word))
      : f.type === "text_over_face" ? (f.picture_id ? uncheckedFaces.get(f.id)?.has(f.picture_id) : uncheckedFaces.has(f.id))
      : (f.type === "slow_stretch" || f.type === "long_pause") && !pacing.has(f.id));
    (insufficient ? diff.not_compared : diff.resolved).push(f);
  }
  const record = { revision: tl.revision, config, findings: [...findings, ...diff.not_compared] };
  if (!same || JSON.stringify(same.findings) !== JSON.stringify(record.findings)) {
    try {
      const dir = ensureDir(root, dirname(file));
      withLock(join(dir, "lock"), () => {
        const next = [record, ...load().filter((r) => r.revision !== tl.revision || r.config !== config)].sort((a, b) => b.revision - a.revision).slice(0, 24);
        writeReviewFile(root, file, JSON.stringify(next));
      });
    } catch (e) {
      if (!(e instanceof EditError && ["not_writable", "unsafe_path", "unsupported_fs", "locked"].includes(e.code)) && !notWritable(e as NodeJS.ErrnoException)) throw e;
    }
  }
  return diff;
}

const PRIORITY = ["validation_error", "black_frames", "low_text_contrast", "text_unsafe", "long_pause", "text_over_face", "text_too_short", "slow_stretch"];

export function reviewSuggestions(tl: Timeline, project: string, duration: number, diff: ReturnType<typeof rememberReview>) {
  const clips = tl.tracks.flatMap((tr) => tr.clips);
  const out: { finding?: string; reason: string; tool: string; args: object }[] = [];
  const rank = (type: string) => PRIORITY.includes(type) ? PRIORITY.indexOf(type) : PRIORITY.length;
  const ordered = [diff.new, diff.unchanged].flatMap((xs) => [...xs].sort((a, b) => rank(a.type) - rank(b.type)));
  const suggested = new Set<string>();
  for (const f of ordered) {
    if (out.length >= 3) break;
    const key = JSON.stringify([f.type, f.id]);
    if (suggested.has(key)) continue;
    suggested.add(key);
    const caption = clips.find((c) => c.id === f.id)?.type === "captions";
    const fix = f.fix ?? (f.type === "low_text_contrast"
      ? { op: "update_clip", id: f.id, set: { color: "#ffffff", gradient: null, background: { color: "#000000" },
        ...(caption && { highlight_color: "#ffffff", highlight_bg: null }) } } : undefined);
    out.push({ finding: f.type, reason: f.hint ?? f.message, ...(fix
      ? { tool: "apply_ops", args: { project, revision: tl.revision, ops: [fix] } }
      : { tool: "preview_frame", args: { project, t: f.evidence?.t ?? f.t } }) });
  }
  if (!out.length && duration > 0) out.push({ reason: "Render a draft and check its output before exporting.", tool: "render", args: { project, draft: true } });
  return out;
}
