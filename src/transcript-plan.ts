import type { TranscriptOpts } from "./analyze.ts";
import { type Asset, type Dict, EditError, findClip, refuseUnknown, type Timeline } from "./model.ts";
import { own } from "./own.ts";
import { DEFAULT_FILLERS, endsSentence, type RoughOptions } from "./rough-cut.ts";
import type { TranscriptWord } from "./transcript.ts";

export function args(value: unknown, keys: string[], name: string): Dict {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EditError(`${name} must be an object`, "bad_arg", `allowed fields: ${keys.join(", ")}`);
  refuseUnknown(Object.keys(value), keys, name);
  return value as Dict;
}

export function bounded(v: unknown, name: string, fallback: number, min: number, max: number, integer = false) {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v)))
    throw new EditError(`invalid ${name}: ${JSON.stringify(v)}`, "bad_value", `${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
  return v;
}

export function requiredString(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new EditError(`${name} needs a string`, "bad_arg", `give ${name} as 1 to ${max} characters of text`);
  return value;
}

export function transcriptOpts(o: Dict): TranscriptOpts {
  const language = o.language === undefined ? undefined : requiredString(o.language, "language", 32);
  const model = o.model === undefined ? undefined : requiredString(o.model, "model", 4096);
  if (o.refine === undefined || o.refine === false) return { language, model };
  const a = o.refine === true ? {} : args(o.refine, ["search_ms", "noise_db"], "refine");
  return { language, model, refine: { search_ms: bounded(a.search_ms, "search_ms", 120, 10, 500), noise_db: bounded(a.noise_db, "refine noise_db", -38, -90, -1) } };
}

export function roughOpts(value: unknown): RoughOptions & { noise_db: number } {
  const a = value === undefined ? {} : args(value, ["max_silence", "keep_silence", "breath", "noise_db", "fillers", "retakes"], "rough_cut options");
  if (a.fillers !== undefined && (!Array.isArray(a.fillers) || a.fillers.length > 100))
    throw new EditError("fillers must be a list of up to 100 phrases", "bad_value", 'e.g. fillers: ["ờ", "thì là"], or [] for none');
  if (a.retakes !== undefined && typeof a.retakes !== "boolean") throw new EditError("retakes must be true or false", "bad_value", "use false to detect only fillers and silences");
  return { fillers: a.fillers?.map((v: unknown) => requiredString(v, "filler", 100)) ?? DEFAULT_FILLERS, retakes: a.retakes ?? true,
    max_silence: bounded(a.max_silence, "max_silence", 1.5, 0.1, 60), keep_silence: bounded(a.keep_silence, "keep_silence", 0.8, 0, 60),
    breath: bounded(a.breath, "breath", 0.25, 0, 10), noise_db: bounded(a.noise_db, "noise_db", -35, -90, -1) };
}

export function speechAsset(tl: Timeline, id: unknown): Asset {
  const a = own(tl.assets, requiredString(id, "asset"));
  if (!a?.path) throw new EditError(`no asset '${id}' in this project`, "not_found", "pass a project asset id, or use import_media first");
  if (a.kind !== "video" && a.kind !== "audio") throw new EditError(`asset '${id}' does not contain speech media`, "bad_type", "choose a local video or audio asset");
  return a;
}

export function speechClip(tl: Timeline, id: unknown) {
  const c = findClip(tl, requiredString(id, "id"))[2];
  if (c.type !== "video" && c.type !== "audio") throw new EditError(`clip '${c.id}' is not video or audio`, "bad_type", "choose a video or audio clip");
  if (c.reverse || c.freeze || c.loop || c.keyframes?.speed)
    throw new EditError(`clip '${c.id}' does not play forward at a constant speed`, "unsupported", "remove reverse, freeze, loop or the speed ramp first");
  return { c, a: speechAsset(tl, c.asset) };
}

export type Cue = { id: string; start: number; end: number; text: string; from: number; to: number };
export function makeCues(words: TranscriptWord[], duration: number): Cue[] {
  const out: Cue[] = [];
  for (let i = 0; i < words.length && words[i].start < duration; ) {
    const from = i, start = words[i].start;
    let end = words[i].end;
    while (i + 1 < words.length && i - from < 15 && words[i + 1].start < duration && words[i + 1].end - start <= 6
      && words[i + 1].start - end < 0.55 && !endsSentence(words[i].text)) end = Math.max(end, words[++i].end);
    end = Math.min(duration, end);
    if (end > start) out.push({ id: `c${out.length + 1}`, start, end, text: words.slice(from, i + 1).map((w) => w.text).join(" "), from, to: i });
    i++;
  }
  return out;
}

export function checkFingerprint(given: unknown, actual: string) {
  if (requiredString(given, "fingerprint", 64) !== actual)
    throw new EditError("the source or transcript options no longer match this fingerprint", "stale_source", "read transcript_cues again and reselect using the current IDs and options");
}

export function planShortlist(cues: Cue[], input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 50)
    throw new EditError("shortlist needs 1 to 50 selections", "bad_value", "pass [{start_cue,end_cue,title,reason}] from transcript_cues");
  const cue = (id: unknown) => {
    const index = typeof id === "string" && /^c[1-9]\d*$/.test(id) ? Number(id.slice(1)) - 1 : -1;
    if (!cues[index]) throw new EditError(`cue '${id}' is not in this transcript`, "out_of_range", cues.length ? `choose a cue ID c1 through c${cues.length} from transcript_cues` : "this transcript has no cues");
    return index;
  };
  const selections = input.map((item, index) => {
    const a = args(item, ["start_cue", "end_cue", "title", "reason"], "shortlist item"), from = cue(a.start_cue), to = cue(a.end_cue);
    const start = cues[from].start, end = cues[to].end;
    if (from > to || end - start <= 0.001) throw new EditError(`shortlist item ${index + 1} is reversed or empty`, "bad_value", "end_cue must be at or after start_cue and cover a playable span");
    return { index, start_cue: a.start_cue as string, end_cue: a.end_cue as string, title: requiredString(a.title, "title", 120),
      reason: requiredString(a.reason, "reason", 1000), start, end };
  });
  const accepted: typeof selections = [], dropped: { index: number; overlaps: number }[] = [];
  for (const selection of selections) {
    const overlap = accepted.find((x) => selection.start < x.end && x.start < selection.end);
    if (overlap) dropped.push({ index: selection.index, overlaps: overlap.index });
    else accepted.push(selection);
  }
  accepted.sort((a, b) => a.start - b.start || a.index - b.index);
  return { accepted, dropped };
}
