// apply_direction writes ordinary edits onto the timeline, keeping ids and one undo step.
import { bestWindow, readCatalog } from "./catalog.ts";
import * as AN from "./analyze.ts";
import { beatsOnTimeline, type Clip, clipDur, clipStart, computedDuration, type Dict, EditError, lengthRuled, linkedAudio, musicClips, parseTime, resolve, round6, soleAudio, sourceLen, suggest, TEXTY, type Timeline } from "./model.ts";
import { DIRECTIONS, SHOT_PATTERN } from "./directions.ts";
import { own } from "./own.ts";
import { isPinned } from "./pin.ts";
import { placed } from "./presets.ts";
import type { OpHelpers } from "./ops.ts";

const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** the fields a text or captions preset sets, and where it sits: a direction clears them before it applies its preset, so no field of the old style outlives it (a kept y would beat the new safe position, a kept box would sit under new light text) */
const STYLE = ["font", "font_size", "color", "stroke", "background", "shadow", "glow", "gradient", "uppercase", "enter", "exit", "rotation", "italic", "letter_spacing", "align", "line_height",
  "weight", "reveal",
  "highlight_color", "highlight_bg", "style", "max_words", "position", "margin", "max_width", "x", "y"];
/** characters per second a title is read at: review's text_too_short rule */
const CPS = 15;
/** the seconds a shot must last for the titles attached to it to be read: each title's offset + reading time + its end offset */
function titleNeed(tl: { tracks: { clips: Clip[] }[] }, shot: Clip): number {
  let need = 0;
  for (const tr of tl.tracks) for (const c of tr.clips) {
    if (c.type !== "text" || c.attach_to !== shot.id || c.enabled === false) continue;
    const chars = [...String(c.text ?? "").replace(/\s+/g, " ").trim()].length;
    need = Math.max(need, parseTime(c.offset ?? 0) + Math.max(1, chars / CPS) + parseTime(c.end_offset ?? 0));
  }
  return Math.ceil(need * 1000 - 1e-6) / 1000; // up to the millisecond: review compares the exact reading time
}

// Picture edits never touch audio. Measure before even the first trim: adding a transition can change an until_end shot,
// and a shot outside the selection can follow one inside it. Keep offsets (including J/L cuts) and both speeds untouched.
function detachedSound(tl: Timeline) {
  resolve(tl);
  const pairs = tl.tracks.flatMap((t) => t.clips).flatMap((picture) => {
    const pieces = linkedAudio(tl, picture);
    if (!pieces.length) return [];
    const audio = pieces.length === 1 ? pieces[0][1] : undefined;
    const sound = audio && { audio, from: parseTime(audio.in ?? 0), had: "in" in audio, length: clipDur(audio), original: audio.duration,
      ratio: (Number(audio.speed ?? 1) || 1) / (Number(picture.speed ?? 1) || 1) };
    return [{ picture, from: parseTime(picture.in ?? 0), length: clipDur(picture), sound }];
  });
  /** the detached sound as it is now: a rejected beat spacing puts it back with the shots */
  const save = () => {
    const kept = pairs.flatMap(({ sound }) => (sound ? [[sound.audio, "in" in sound.audio, sound.audio.in, sound.audio.duration] as const] : []));
    return () => { for (const [audio, had, from, duration] of kept) { audio.duration = duration; if (had) audio.in = from; else delete audio.in; } };
  };
  // Every layout the direction reads (beat origins, reading times, overruns) needs the sound in step with the pictures, since a
  // sound can set a picture's length or the timeline end. final: the edit is done, so refuse a net change no one sound can follow.
  const sync = (final: boolean) => {
    // An audio duration can itself drive another picture's match_duration or the timeline end. Propagate one link
    // per pass, always from the original pair, and refuse a circular dependency rather than save drift.
    for (let pass = 0; pass <= pairs.length; pass++) {
      resolve(tl);
      const warnings: string[] = [];
      let changed = false;
      const split: Clip[] = [];
      for (const { picture, from, length, sound } of pairs) {
        const shift = parseTime(picture.in ?? 0) - from, delta = clipDur(picture) - length;
        if (picture.reverse) {
          if (shift || delta) warnings.push("detached audio of reversed shot '" + picture.id + "' was not trimmed; trim it yourself");
          continue;
        }
        if (!sound) { if (shift || delta) split.push(picture); continue; }
        const { audio } = sound, start = shift ? round6(sound.from + shift * sound.ratio) : sound.from;
        const duration = delta ? round6(sound.length + delta) : sound.length;
        if (start === parseTime(audio.in ?? 0) && duration === clipDur(audio)) continue;
        if (lengthRuled(audio)) {
          if (shift || delta) warnings.push("detached audio '" + audio.id + "' was not trimmed (its length is computed); trim it yourself");
          continue;
        }
        const empty = duration <= 0.04 || start < 0;
        if (empty) warnings.push("detached audio '" + audio.id + "' was not trimmed (it would become empty); trim it yourself");
        const target = empty || !delta ? sound.original : duration;
        if (audio.duration !== target) { audio.duration = target; changed = true; }
        if (!empty && start !== parseTime(audio.in ?? 0)) { if (start === sound.from && !sound.had) delete audio.in; else audio.in = start; }
      }
      if (!changed) {
        if (final && split.length) soleAudio(tl, split[0], "apply_direction"); // same refusal as trim_clip, only for a net change
        return warnings;
      }
    }
    throw new EditError("detached audio and picture lengths depend on each other", "computed_duration", "give the shots their own lengths before applying a direction");
  };
  return { sync, save };
}

export function registerDirectionOps(h: OpHelpers) {
  h.op("apply_direction", "Give the cut a creative direction: " + Object.entries(DIRECTIONS).map(([k, d]) => k + " (" + d.doc + ")").join("; ") + ". Rewrites the fields of the clips already there (nothing is added, ids stay): " +
    "shot lengths (a shot outside the direction's range keeps its best-measured window from the moment catalog when indexed, else its head), look, motion, transitions, title and caption presets, music gain and ducking, " +
    "and, with a music bed on a music track, the cuts on its beats. Edit any field afterwards; review checks the result.",
    { name: Object.keys(DIRECTIONS).join("|"), ids: "limit the shots to these clips of the primary storyline (default: all)" }, async (p, tl, a) => {
      const d = own(DIRECTIONS, a.name);
      if (!d) { const s = suggest(String(a.name), Object.keys(DIRECTIONS)); throw new EditError("unknown direction '" + a.name + "'", "bad_direction", (s ? "did you mean '" + s + "'? " : "") + "directions: " + Object.keys(DIRECTIONS).join(", ")); }
      const main = tl.tracks.find((t) => t.magnetic && (t.kind ?? "video") !== "audio");
      if (!main) throw new EditError("the timeline has no primary storyline (a magnetic video track)", "no_main", "a direction is applied to the shots of the magnetic track");
      if (a.ids !== undefined && (!Array.isArray(a.ids) || !a.ids.every((x: unknown) => typeof x === "string"))) throw new EditError("ids must be a list of clip ids", "bad_value");
      const want = a.ids ? new Set<string>(a.ids) : null;
      if (want) for (const id of want) if (!main.clips.some((c) => c.id === id)) throw new EditError("'" + id + "' is not a clip of '" + main.id + "'", "not_found", "shots on the primary storyline: " + main.clips.map((c) => c.id).join(", "));
      const sound = detachedSound(tl);
      const shots = main.clips.filter((c) => c.enabled !== false && (c.type === "video" || c.type === "image"));
      const chosen = shots.filter((c) => !want || want.has(c.id)), rows: Dict[] = [], unindexed = new Set<string>();
      const [lo, hi] = d.shot;
      let k = 0;
      for (const c of chosen) {
        const row: Dict = { id: c.id };
        rows.push(row);
        const cur = clipDur(c), sp = Number(c.speed ?? 1) || 1, asset = tl.assets[c.asset];
        if (c.match_duration !== undefined || c.until_end || c.end_at !== undefined) row.length = "kept: its length is computed";
        else if (c.reverse || c.loop || c.freeze || c.keyframes?.speed) row.length = "kept: it is reversed, looped, frozen or ramped";
        else if (cur >= Math.max(lo, titleNeed(tl, c)) - 1e-6 && cur <= hi + 1e-6) row.length = "kept: already " + r3(cur) + " s";
        else {
          const target = r3(Math.max(lo + (hi - lo) * SHOT_PATTERN[k++ % SHOT_PATTERN.length], titleNeed(tl, c)));
          if (titleNeed(tl, c) > lo + (hi - lo) * SHOT_PATTERN[(k - 1) % SHOT_PATTERN.length]) row.title_need = titleNeed(tl, c);
          if (c.type === "image") { await h.call("update_clip", p, tl, { id: c.id, set: { duration: target } }); row.length = "set " + target + " s (a still)"; }
          else if (target >= cur) {
            const room = asset?.duration ? (Number(sourceLen(asset, c.type)) - parseTime(c.in ?? 0)) / sp : target, to = r3(Math.min(target, room));
            if (to > cur + 1e-6) { await h.call("update_clip", p, tl, { id: c.id, set: { duration: to } }); row.length = "held to " + to + " s" + (to < target ? " (the source ends)" : ""); } else row.length = "kept: the source ends at " + r3(cur) + " s";
          } else {
            const cat = asset?.kind === "video" ? readCatalog(p.root, p.abs(asset.path)) : null, from = parseTime(c.in ?? 0);
            const at = cat ? bestWindow(cat, from, from + cur * sp, target * sp) : null;
            if (!cat) unindexed.add(c.asset);
            await h.call("update_clip", p, tl, { id: c.id, set: { in: round6(at ?? from), duration: target } });
            row.length = "cut to " + target + " s" + (at !== null ? ", the best-measured window at source " + at + " s" : " from its start (not indexed: index_moments to choose the window)");
            if (at !== null) row.window = at;
          }
        }
        await h.call("update_clip", p, tl, { id: c.id, set: { color: { look: d.look }, motion: d.motion } });
      }
      for (const c of chosen) {
        const i = main.clips.indexOf(c);
        if (i > 0) await h.call("add_transition", p, tl, { to: c.id, type: d.transition.type, duration: d.transition.duration });
      }
      sound.sync(false);
      // typography: every title and captions clip on a drawn top-level track, placed inside the safe area of the canvas
      const texts: string[] = [];
      for (const tr of tl.tracks) if ((tr.kind ?? "video") !== "audio") for (const c of tr.clips) {
        if (!TEXTY.has(c.type) || c.enabled === false) continue;
        const path: string[] = Object.keys(c.keyframes ?? {}).filter((x) => x === "x" || x === "y");
        // a pinned title keeps its corners: nothing of the preset places it
        const clear = Object.fromEntries(STYLE.filter((k) => k in c && !path.includes(k)).map((k) => [k, null]));
        if (Object.keys(clear).length) await h.call("update_clip", p, tl, { id: c.id, set: clear });
        const set: Dict = c.type === "captions" ? { preset: d.caption } : { preset: d.text, ...(path.length || isPinned(c) ? {} : placed(d.text, String(c.text ?? ""), tl.settings.width, tl.settings.height)) };
        await h.call("update_clip", p, tl, { id: c.id, set });
        texts.push(c.id);
      }
      const music = tl.tracks.filter((t) => t.role === "music");
      for (const t of music) await h.call("update_track", p, tl, { id: t.id, set: { volume: d.music.volume, duck: d.music.duck } });
      let beats: string = d.beats ? "no music bed on a music track" : "not used by this direction";
      const bed = musicClips(tl);
      if (d.beats && bed.length && chosen.length) {
        // the cuts follow the beats the music is heard to play on the timeline (start, in-point, speed, only its extent: the beats review compares the cuts with), each run of
        // adjacent chosen shots on its own: a shot that was not chosen keeps its length (the shot after a run is where the last cut lands, and is not retimed)
        const tb: number[] = [];
        for (const c of bed) tb.push(...beatsOnTimeline(c, AN.analysis(p, { kind: "beats", path: p.abs(tl.assets[c.asset].path) }).beats));
        tb.sort((x, y) => x - y);
        const runs: Clip[][] = [];
        for (const c of chosen) { const last = runs[runs.length - 1]; if (last && main.clips.indexOf(last[last.length - 1]) + 1 === main.clips.indexOf(c)) last.push(c); else runs.push([c]); }
        const kept = main.clips.map((c) => [c, c.duration, c.until_end] as const), keptSound = sound.save(), tried: string[] = [];
        const restore = () => { for (const [c, dur, ue] of kept) { c.duration = dur; if (ue === undefined) delete c.until_end; else c.until_end = ue; } keptSound(); resolve(tl); };
        // a cut on every beat can leave a title too little time to read: the spacing widens (2x, 4x, 8x) until every attached title has its reading time
        beats = "not snapped";
        for (const every of [1, 2, 4, 8].map((m) => m * d.beats)) {
          let used = 0, expected = 0, failed = "";
          const left: string[] = [];
          for (const run of runs) {
            sound.sync(false);
            const origin = clipStart(run[0]), next = main.clips[main.clips.indexOf(run[run.length - 1]) + 1];
            // snap_to_beats counts the first beat it is given as the start of the run: the beat at or after the run's start, or (a run that starts later in the cut) the start itself.
            // A cut is on the frame nearest to its beat, so that start may be half a frame before the beat it stands for
            const rel = tb.map((t) => t - origin).filter((t) => (origin > 1e-6 ? t > 0.5 / Number(tl.settings.fps) + 1e-6 : t >= -1e-6));
            if (origin > 1e-6) rel.unshift(0);
            let snap: Dict;
            try { snap = await h.call("snap_to_beats", p, tl, { track: main.id, beats: rel, every, from: run[0].id, to: (next ?? run[run.length - 1]).id }); } catch (e) { if (!(e instanceof EditError)) throw e; failed = e.message; break; }
            used += Number(snap.beats_used);
            for (const c of next ? run : run.slice(0, -1)) {
              if (computedDuration(c)) left.push(c.id); else expected++;
            }
          }
          if (failed) { restore(); beats = "not snapped: " + failed; break; }
          sound.sync(false);
          // a spacing is refused when a title would be too short to read, or a shot would be held past the end of its file (the picture would freeze: validation only warns)
          const short = chosen.filter((c) => clipDur(c) < titleNeed(tl, c) - 1e-6), over = chosen.filter((c) => overrun(tl, c) > 0.05);
          if (!short.length && !over.length) {
            beats = "cuts on every " + every + " beat(s) of " + bed.map((c) => c.id).join(", ") + (every > d.beats ? " (wider than the direction's " + d.beats + ": a title needs time to be read)" : "")
              + (left.length ? "; off the beat, their length is computed: " + left.join(", ") : "")
              + (used < expected ? "; the bed's beats end after " + used + " cut(s): the last " + (expected - used) + " shot(s) keep their lengths, off the beat" : "");
            break;
          }
          if (over.length) { const held = over.map((c) => c.id + " would be held " + overrun(tl, c).toFixed(2) + " s"); restore(); beats = "not snapped: on the beats every " + every + " beat(s) " + held.map((x) => x + " past the end of its file (a frozen picture)").join(", ") + "; the shots keep their lengths"; break; }
          tried.push(every + ": " + short.map((c) => c.id).join(","));
          restore();
          beats = "not snapped: at every " + tried.join("; ") + " a title would be too short to read";
        }
      }
      const warnings = sound.sync(true);
      return { direction: a.name, shots: rows, titles: texts, music: music.map((t) => t.id), beats, ...(warnings.length && { warnings }), ...(unindexed.size && { unindexed: [...unindexed], hint: "index_moments first to cut each shot to its best-measured window" }) };
    });
}

/** how far past the end of its file a video shot plays (seconds of the timeline); 0 when it fits, or is not a plain forward video */
function overrun(tl: Timeline, c: Clip): number {
  const a = tl.assets[c.asset];
  if (c.type !== "video" || a?.kind !== "video" || !(Number(a.duration) > 0) || c.loop || c.freeze || c.reverse || c.keyframes?.speed) return 0;
  return Math.max(0, parseTime(c.in ?? 0) + clipDur(c) * (Number(c.speed ?? 1) || 1) - Number(sourceLen(a, "video"))) / (Number(c.speed ?? 1) || 1); // the picture's end, not a longer sound's
}
