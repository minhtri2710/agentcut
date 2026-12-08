import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { audioSources, buildAudio, voiceSpans } from "./audio.ts";
import { loadCanvas } from "./canvas.ts";
import { exportTimeline, firstSampleFrame, handoffFindings, rateOf, type InterchangeFormat, type Skipped } from "./export.ts";
import { allClips, clipEnd, clipStart, type Asset, type Clip, EditError, normAnim, parseColor, parseTime, playsFrom, totalDuration, type Timeline, type Track, VISUAL_TYPES } from "./model.ts";
import { attachPrepared, attachStems } from "./ops-vision.ts";
import { refuseSource } from "./project.ts";
import { commit, liveTemp, removeTemp, tmpSibling } from "./safe-write.ts";

type Bake = { id: string; file: string; start_frame: number; end_frame: number; reasons: Skipped[] };
type Piece = { tr: Track; clips: Clip[]; reasons: Skipped[] };
const drawn = (c: Clip) => c.enabled !== false && VISUAL_TYPES.has(c.type);

function piecesOf(tl: Timeline, findings: Skipped[]) {
  const byId = new Map<string, Skipped[]>();
  for (const f of findings) {
    if (!byId.has(f.id)) byId.set(f.id, []);
    byId.get(f.id)!.push(f);
  }
  const output: Piece[] = [];
  for (const tr of tl.tracks) {
    const ends = tr.clips.map((_, i) => i);
    const indexes = new Map(tr.clips.map((c, i) => [c, i]));
    tr.clips.forEach((c, i) => {
      if (!normAnim(c.transition, 0.5)) return;
      const prev = playsFrom(tr, i, { start: clipStart, end: clipEnd, drawn });
      if (prev) ends[indexes.get(prev)!] = Math.max(ends[indexes.get(prev)!], i);
      else if (tr.magnetic && i > 0) ends[i - 1] = i;
    });
    for (let i = 0; i < tr.clips.length;) {
      let e = ends[i];
      for (let j = i + 1; j <= e; j++) e = Math.max(e, ends[j]);
      const clips = tr.clips.slice(i, e + 1);
      i = e + 1;
      const reasons = clips.flatMap((c) => byId.get(c.id) ?? []);
      if (!reasons.length || clips.some((c) => c.blend && c.blend !== "normal" || [...allClips(c.tracks ?? [])].some((x) => x.pending) || c.pending)) continue;
      if (!clips.some((c) => c.enabled !== false && (drawn(c) && !tr.hidden && tr.kind !== "audio" || c.type === "audio" || c.type === "video"))) continue;
      output.push({ tr, clips, reasons });
    }
  }
  return output;
}

function isolated(tl: Timeline, tr: Track, clips: Clip[], end: number, fps: number): Timeline {
  const assets = Object.fromEntries(Array.from(allClips([{ ...tr, clips }])).flatMap((c) => c.asset && Object.hasOwn(tl.assets, c.asset) ? [[c.asset, tl.assets[c.asset]]] : []));
  return { ...tl, assets, settings: { ...tl.settings, duration: end, fps, background: "#00000000", effects: [], loudness: null }, tracks: [{
    ...tr, magnetic: false, clips: clips.map((c) => {
      const clip = { ...c };
      for (const field of ["attach_to", "offset", "match_duration", "end_offset", "end_at", "until_end"]) delete clip[field];
      return clip;
    }),
  }] };
}

export async function exportBaked(tl: Timeline, format: InterchangeFormat, out: string, root: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  refuseSource(root, tl, out);
  const findings = handoffFindings(tl, format);
  const hasCutoff = Boolean(tl.settings.duration);
  if (!findings.length) return { ...exportTimeline(tl, format, out, root, hasCutoff), baked: [] };
  const pieces = piecesOf(tl, findings);
  const rate = rateOf(tl.settings.fps);
  const frame = (sec: number) => Math.round(sec * rate.fps + 1e-9);
  const boundary = (sec: number) => firstSampleFrame(sec, rate.fps);
  const audioStart = (sec: number) => Math.max(0, Math.floor((sec + 1e-9) * rate.fps));
  const limit = frame(totalDuration(tl));
  const { renderVideo } = await import("./encode.ts");
  await loadCanvas();
  const target = out + ".media-" + randomUUID();
  const staging = liveTemp(mkdtempSync(tmpSibling(target, root) + "-"));
  const baked: Bake[] = [], replacements = new Map<Clip, Clip>(), removed = new Set<Clip>(), buses = new Map<Track, Track>();
  const assets: Record<string, Asset> = { ...tl.assets };
  const extra: Track[] = [], ids = new Set([...tl.tracks.map((tr) => tr.id), ...Array.from(allClips(tl.tracks), (c) => c.id), ...Object.keys(assets)]);
  const id = (base: string) => { while (ids.has(base)) base += "_"; ids.add(base); return base; };
  let serial = 0;
  const media = (ext: string) => {
    const name = "bake-" + ++serial + ext;
    return { file: join(target, name), temp: join(staging, name), asset: id("_handoff" + serial) };
  };
  let published = false, linked = false;
  try {
    const voice = voiceSpans(tl);
    const bakeAudio = async (slice: Timeline, a: number, b: number) => {
      const { file, temp, asset } = media(".wav");
      await buildAudio(slice, temp, a / rate.fps, b / rate.fps, signal, voice, "pcm_f32le");
      assets[asset] = { path: file, kind: "audio", duration: (b - a) / rate.fps, has_audio: true };
      return { file, asset };
    };
    for (const tr of tl.tracks) {
      const reasons = findings.filter((f) => f.id === tr.id && (f.type === "audio_fx" || f.type === "duck"));
      if (!reasons.length) continue;
      const slice = attachStems(isolated(tl, tr, tr.clips, limit / rate.fps, rate.fps), root);
      const src = audioSources(slice);
      if (!src.length) continue;
      const a = audioStart(Math.min(...src.map(({ clip }) => clipStart(clip)))), b = Math.min(limit, boundary(Math.max(...src.map(({ clip }) => clipEnd(clip)))));
      if (a >= b) continue;
      const { file, asset } = await bakeAudio(slice, a, b);
      buses.set(tr, { id: id("_handoff_bus"), name: tr.name ?? tr.id, role: tr.role, kind: "audio",
        clips: [{ id: id("_handoff_audio"), name: tr.name ?? tr.id, type: "audio", asset, start: a / rate.fps, duration: (b - a) / rate.fps }] });
      baked.push({ id: tr.id, file, start_frame: a, end_frame: b, reasons });
    }
    for (const { tr, clips, reasons } of pieces) {
      signal?.throwIfAborted();
      const visual = !tr.hidden && tr.kind !== "audio" && clips.some(drawn);
      const from = Math.min(...clips.map(clipStart)), to = Math.max(...clips.map(clipEnd));
      const a = (visual ? boundary : audioStart)(from), b = Math.min(limit, boundary(to));
      if (a >= b) continue;
      const start = a / rate.fps, end = b / rate.fps;
      const slice = isolated(tl, { ...tr, muted: tr.muted || buses.has(tr), duck: undefined }, clips, end, rate.fps);
      if (!visual && !audioSources(slice).length) continue;
      const input = visual ? attachPrepared(slice, root) : attachStems(slice, root);
      const first = clips[0], type = visual ? "video" : "audio";
      let audio: { file: string; a: number } | undefined;
      let file: string, asset: string;
      if (visual) {
        const m = media(".mov"); ({ file, asset } = m);
        const audioA = audioStart(from) < a ? Math.min(a, ...audioSources(input).map(({ clip }) => audioStart(clipStart(clip)))) : a;
        if (audioA < a) {
          const wav = await bakeAudio(input, audioA, b);
          audio = { file: wav.file, a: audioA };
          extra.push({ id: id("_handoff_audio"), kind: "audio", clips: [{ id: id("_handoff_sound"), name: first.name ?? first.id,
            type: "audio", asset: wav.asset, start: audioA / rate.fps, duration: (b - audioA) / rate.fps }] });
        }
        const picture = audio ? { ...input, tracks: input.tracks.map((t) => ({ ...t, muted: true })) } : input;
        const result = await renderVideo(picture, root, m.temp, {
          start, end, signal, audioSidechain: voice, fontDirs: [join(root, "fonts")], codec: "prores_4444", alpha: true,
        });
        if (result.frames !== b - a) throw new EditError("baked clip does not match its timeline frame range", "encode_failed", "try exporting without bake");
        assets[asset] = { path: file, kind: "video", duration: (b - a) / rate.fps,
          width: Number(result.width), height: Number(result.height), fps: rate.fps, alpha: true, has_audio: !!result.has_audio };
      } else ({ file, asset } = await bakeAudio(input, a, b));
      const replacement = { id: first.id, name: first.name ?? first.id, type, asset, in: 0, start, duration: end - start };
      if (!visual && tr.magnetic && tr.kind !== "audio") {
        extra.push({ id: id("_handoff_audio"), kind: "audio", clips: [replacement] });
        const gapStart = boundary(from) / rate.fps;
        replacements.set(first, { id: id("_handoff_gap"), type: "gap", start: gapStart, duration: end - gapStart });
      } else replacements.set(first, replacement);
      for (const c of clips.slice(1)) removed.add(c);
      for (const c of clips) baked.push({ id: c.id, file, start_frame: a, end_frame: b, reasons: reasons.some((r) => r.id === c.id)
        ? reasons.filter((r) => r.id === c.id) : [{ id: c.id, type: "transition", reason: "shares a rendered transition with a clip that could not translate natively" }] });
      if (audio) baked.push({ id: first.id, file: audio.file, start_frame: audio.a, end_frame: b,
        reasons: [{ id: first.id, type: "audio_timing", reason: "sound starts before the first picture frame; the WAV preserves its sample timing" }] });
    }
    const globals = findings.filter((f) => f.id === "settings" && f.type === "effects");
    const opaque = parseColor(tl.settings.background ?? "#000000")[3] === 255;
    const blends = tl.tracks.flatMap((tr) => tr.hidden || tr.kind === "audio" ? [] : tr.clips
      .filter((c) => drawn(c) && c.blend && c.blend !== "normal").map((c) => ({ clip: c, reason: { id: c.id, type: "blend", reason: `cross-layer blend '${c.blend}' needs the composited picture` } })));
    const composites = new Set<string>();
    if ((globals.length || blends.length) && opaque && limit > 0 && ![...allClips(tl.tracks)].some((c) => c.pending && Object.keys(c.pending).length)) {
      type Window = { a: number; b: number; reasons: Set<Skipped> };
      const windows: Window[] = [];
      for (const fx of tl.settings.effects ?? []) {
        const flash = fx.type === "flash";
        const start = parseTime(fx.start ?? 0) + (flash ? Math.max(0, parseTime(fx.at ?? 0)) : 0);
        const duration = flash ? parseTime(fx.duration ?? 0.25) + Math.min(0, parseTime(fx.at ?? 0)) : fx.duration === undefined ? Infinity : parseTime(fx.duration);
        const a = Math.max(0, boundary(start)), b = Math.min(limit, boundary(start + duration));
        if (a < b) windows.push({ a, b, reasons: new Set(globals) });
      }
      for (const { clip, reason } of blends) {
        const a = Math.max(0, boundary(clipStart(clip))), b = Math.min(limit, boundary(clipEnd(clip)));
        if (a < b) windows.push({ a, b, reasons: new Set([reason]) });
      }
      windows.sort((a, b) => a.a - b.a);
      const merged: Window[] = [];
      for (const win of windows) {
        const prev = merged.at(-1);
        if (prev && win.a <= prev.b) { prev.b = Math.max(prev.b, win.b); for (const f of win.reasons) prev.reasons.add(f); }
        else merged.push(win);
      }
      const layer: Track = { id: id("_handoff_composite"), kind: "video", clips: [] };
      const input = merged.length ? attachPrepared(structuredClone({ ...tl, settings: { ...tl.settings, fps: rate.fps, duration: limit / rate.fps },
        tracks: tl.tracks.map((tr) => ({ ...tr, muted: true })) }), root) : undefined;
      if (input) for (const { a, b, reasons } of merged) {
        const { file, temp, asset } = media(".mov"), start = a / rate.fps, end = b / rate.fps;
        const result = await renderVideo(input, root, temp, { start, end, signal, fontDirs: [join(root, "fonts")], codec: "prores_4444" });
        assets[asset] = { path: file, kind: "video", width: Number(result.width), height: Number(result.height), fps: rate.fps, duration: end - start };
        layer.clips.push({ id: id("_handoff_effect"), name: "AgentCut composite", type: "video", asset, start, duration: end - start, muted: true });
        for (const reason of reasons) {
          if (reason.type === "blend") composites.add(reason.id);
          baked.push({ id: reason.id, file, start_frame: a, end_frame: b, reasons: [reason] });
        }
      }
      if (layer.clips.length) extra.push(layer);
    }
    signal?.throwIfAborted();
    const output = { ...tl, assets, settings: baked.some((b) => b.id === "settings") ? { ...tl.settings, effects: [] } : tl.settings, tracks: [
      ...tl.tracks.flatMap((tr) => {
        const bus = buses.get(tr);
        if (bus && tr.kind === "audio") return [bus];
        const hasBaked = tr.clips.some((c) => replacements.has(c));
        const track = { ...tr, ...(bus && { muted: true }), ...(hasBaked && { volume: 1 }),
          clips: tr.clips.filter((c) => !removed.has(c)).map((c) => replacements.get(c) ??
            (hasBaked && tr.volume !== undefined && tr.volume !== 1 ? { ...c, volume: Number(c.volume ?? 1) * tr.volume } : c)) };
        return bus ? [track, bus] : [track];
      }), ...extra,
    ] };
    if (baked.length) { commit(staging, target); published = true; }
    const result = exportTimeline(output, format, out, root, hasCutoff || baked.length > 0);
    linked = true;
    const skipped = result.skipped.flatMap((f) => {
      if (!composites.has(f.id) || f.type !== "fields") return [f];
      const other = f.reason.replace(/^not exported: /, "").split(", ").filter((r) => !r.startsWith("blend '"));
      return other.length ? [{ ...f, reason: "not exported: " + other.join(", ") }] : [];
    });
    return { ...result, skipped, baked };
  } finally {
    await removeTemp(staging);
    if (published && !linked) await removeTemp(target);
  }
}
