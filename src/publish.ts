import { randomUUID } from "node:crypto";
import { join, resolve as absolute } from "node:path";
import { loadCanvas } from "./canvas.ts";
import { emptyTimeline, outsideTimeline, playedCut, resolve, totalDuration, wordsOnTimeline } from "./layout.ts";
import { attachPrepared } from "./ops-vision.ts";
import { own } from "./own.ts";
import { EditError, parseTime } from "./parse.ts";
import { expandPreset, TEXT_PRESETS } from "./presets.ts";
import { type Project, refuseSource, requireRevision } from "./project.ts";
import { storeZip } from "./publish-zip.ts";
import { writeFile, writeNewDir } from "./safe-write.ts";
import { clone, type Timeline } from "./schema.ts";
import { captionCues, cuesInRange, formatCues } from "./subtitles.ts";

export interface PublishRequest {
  revision: number;
  output?: string;
  copy: { title: string; description: string; tags: string[] };
  poster?: { time?: number | string; text?: string; preset?: string };
  subtitles?: "srt" | "vtt";
  zip?: boolean;
}

export interface OutlineRequest {
  revision: number;
  output?: string;
  asset: string;
  chapters: { title: string; start: number; end: number }[];
}

function bad(field: string, hint: string): never {
  throw new EditError(`invalid ${field}`, "bad_value", hint, field);
}

function fields(value: unknown, name: string, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) bad(name, `pass an object with ${keys.join(", ")}`);
  for (const k of Object.keys(value)) if (!keys.includes(k))
    throw new EditError(`unknown field ${name}.${k}`, "unknown_field", `allowed fields: ${keys.join(", ")}`, `${name}.${k}`);
}

function snapshot(p: Project, revision: number, output?: string) {
  requireRevision(revision);
  if (output !== undefined && (typeof output !== "string" || !output.trim() || output.includes("\0"))) bad("output", "pass a nonempty path");
  const tl = p.load();
  p.checkRevision(revision, tl.revision);
  p.requireValid(tl);
  return resolve(tl);
}

export async function publishKit(p: Project, o: PublishRequest, signal?: AbortSignal, progress?: (done: number, total: number) => void) {
  fields(o, "publish_kit", ["revision", "output", "copy", "poster", "subtitles", "zip"]);
  fields(o.copy, "copy", ["title", "description", "tags"]);
  const { title, description, tags } = o.copy;
  if (typeof title !== "string" || !title.trim()) bad("copy.title", "enter a title you have reviewed");
  if (typeof description !== "string") bad("copy.description", "enter a description (or an empty string)");
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !t.trim())) bad("copy.tags", "pass an array of nonempty tag strings (or [])");
  const poster = o.poster === undefined ? {} : o.poster;
  fields(poster, "poster", ["time", "text", "preset"]);
  if (poster.time !== undefined && typeof poster.time !== "number" && typeof poster.time !== "string") bad("poster.time", "pass seconds or a timecode");
  if (poster.text !== undefined && (typeof poster.text !== "string" || !poster.text.trim())) bad("poster.text", "enter nonempty text or omit the overlay");
  if (poster.preset !== undefined && (typeof poster.preset !== "string" || !poster.text || !own(TEXT_PRESETS, poster.preset))) bad("poster.preset", "pass poster text and a preset from capabilities.text_presets");
  if (o.subtitles !== undefined && o.subtitles !== "srt" && o.subtitles !== "vtt") bad("subtitles", "pass srt or vtt, or omit");
  if (o.zip !== undefined && typeof o.zip !== "boolean") bad("zip", "pass true or false");
  signal?.throwIfAborted();
  const tl = snapshot(p, o.revision, o.output);
  const duration = totalDuration(tl);
  const frames = Math.round(duration * tl.settings.fps);
  if (!(frames > 0)) throw emptyTimeline("there is no video frame to publish");
  const time = poster.time === undefined ? Math.floor(duration * tl.settings.fps / 2) / tl.settings.fps : parseTime(poster.time);
  if (!(time >= 0 && time < duration)) throw outsideTimeline(tl, duration, `poster.time ${time}s is outside the timeline`, "poster.time");
  const subtitle = o.subtitles;
  const cues = subtitle ? cuesInRange(captionCues(tl), 0, frames / tl.settings.fps) : [];
  if (subtitle && !cues.length) throw new EditError("the publish video has no caption cues", "empty", "add captions within the output range or omit subtitles");
  const output = o.output ? absolute(o.output) : join(p.root, "renders", `publish-r${tl.revision}-${randomUUID()}`);
  refuseSource(p.root, tl, output);
  const files = { video: "video.mp4", poster: "poster.png", copy: "post-copy.json", ...(subtitle ? { subtitles: `subtitles.${subtitle}` } : {}), manifest: "manifest.json" };
  const manifest = { version: 1, revision: tl.revision, files, poster: { time, ...(poster.text ? { text: poster.text, preset: poster.preset ?? "title_bold" } : {}) } };
  let warnings: unknown;
  await writeNewDir(output, async (temp) => {
    const draw = attachPrepared(p.absolutized(tl), p.root);
    await loadCanvas();
    const { renderFrame } = await import("./render.ts");
    const { renderVideo } = await import("./encode.ts");
    const still = poster.text ? posterTimeline(draw, duration, poster.text, poster.preset ?? "title_bold") : clone(draw);
    writeFile(join(temp, files.poster), await renderFrame(still, p.root, time, 1, false, "png"), p.root);
    signal?.throwIfAborted();
    const video = await renderVideo(draw, p.root, join(temp, files.video), { signal, progress: progress && ((d, n) => progress(d * 0.95, n)), fontDirs: [join(p.root, "fonts")] });
    warnings = video.warnings;
    writeFile(join(temp, files.copy), JSON.stringify({ title, description, tags }, null, 2) + "\n", p.root);
    if (subtitle) writeFile(join(temp, `subtitles.${subtitle}`), formatCues(cues, subtitle), p.root);
    writeFile(join(temp, files.manifest), JSON.stringify(manifest, null, 2) + "\n", p.root);
    if (o.zip) await storeZip(temp, Object.values(files), join(temp, "publish-kit.zip"), signal);
    signal?.throwIfAborted();
  }, p.root);
  return { output, ...manifest, ...(o.zip ? { zip: join(output, "publish-kit.zip") } : {}), ...(warnings ? { warnings } : {}) };
}

function posterTimeline(tl: Timeline, duration: number, text: string, preset: string) {
  const still = clone(tl);
  const id = (ids: Set<string>) => { let name = "publish-poster"; while (ids.has(name)) name += "_"; return name; };
  still.tracks.push({
    id: id(new Set(still.tracks.map((t) => t.id))),
    clips: [{ ...expandPreset("text", preset, text, {}), enter: undefined, exit: undefined, type: "text", text, start: 0, duration,
      id: id(new Set(still.tracks.flatMap((t) => t.clips.map((c) => c.id)))) }],
  });
  return still;
}

const clock = (seconds: number) => {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = String(seconds % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

export function exportOutline(p: Project, o: OutlineRequest) {
  fields(o, "export_outline", ["revision", "output", "asset", "chapters"]);
  if (typeof o.asset !== "string" || !o.asset) bad("asset", "pass the ID of the transcribed asset from project_info");
  if (!Array.isArray(o.chapters) || !o.chapters.length) bad("chapters", "pass at least one chapter with a title and source word start/end in seconds");
  const chapters = o.chapters.map((c, i) => {
    fields(c, `chapters[${i}]`, ["title", "start", "end"]);
    if (typeof c.title !== "string" || !c.title.trim()) bad(`chapters[${i}].title`, "enter a title");
    if (!Number.isFinite(c.start) || !Number.isFinite(c.end) || c.start < 0 || c.end <= c.start) bad(`chapters[${i}]`, "pass source word seconds with 0 <= start < end");
    return { title: c.title.trim().replace(/\s+/g, " "), start: c.start, end: c.end, index: i };
  });
  const tl = snapshot(p, o.revision, o.output);
  if (!own(tl.assets, o.asset)) throw new EditError(`unknown asset '${o.asset}'`, "not_found", "pass an asset ID from project_info");
  const { cut, unmapped } = playedCut(tl, o.asset, (track, clip) =>
    (clip.type !== "audio" && track.kind !== "audio")
    || (!track.muted && !clip.muted && Number(track.volume ?? 1) * Number(clip.volume ?? 1) > 0));
  const duration = totalDuration(tl);
  const words = wordsOnTimeline(chapters, cut).filter((w) => w.start < duration);
  if (!words.length) throw new EditError("no chapter words survive the edited timeline", "empty", "choose words from a played, forward clip with constant speed");
  const mapped = new Set(words.map((w) => w.index));
  const rows: { title: string; time: number; word_time: number; timestamp: string }[] = [];
  let last = -1, duplicates = 0;
  for (const w of words) {
    const time = Math.floor(w.start);
    if (time === last) { duplicates++; continue; }
    last = time;
    const chapterTime = rows.length ? time : 0;
    rows.push({ title: w.title, time: chapterTime, word_time: w.start, timestamp: clock(chapterTime) });
  }
  const youtube_ready = rows.length >= 3 && rows.every((c, i) => (rows[i + 1]?.time ?? duration) - c.time >= 10);
  const warnings = [
    ...(!youtube_ready ? ["YouTube requires at least three chapters of at least ten seconds each."] : []),
    ...(duplicates ? [`${duplicates} additional chapter occurrence(s) at the same second were omitted.`] : []),
  ];
  const text = rows.map((r) => `${r.timestamp} ${r.title}`).join("\n") + "\n";
  const output = o.output ? absolute(o.output) : undefined;
  if (output) { refuseSource(p.root, tl, output); writeFile(output, text, p.root); }
  return { revision: tl.revision, chapters: rows, text, youtube_ready, warnings, removed: chapters.filter((c) => !mapped.has(c.index)).map((c) => c.index), unmapped, ...(output ? { output } : {}) };
}
