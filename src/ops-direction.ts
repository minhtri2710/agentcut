// apply_direction: one named creative direction (directions.ts) written onto the timeline as ordinary edits. Every change goes through the op that owns it
// (trim_clip, update_clip, add_transition, update_track, snap_to_beats), so detached audio, attached titles and the rules of each op hold, ids stay and the batch is one undo step.
import { bestWindow, readCatalog } from "./catalog.ts";
import * as AN from "./analyze.ts";
import { beatsOnTimeline, type Clip, clipDur, clipStart, type Dict, EditError, musicClips, parseTime, resolve, sourceLen, suggest, TEXTY, type Timeline } from "./model.ts";
import { DIRECTIONS, SHOT_PATTERN } from "./directions.ts";
import { own } from "./own.ts";
import { placed } from "./presets.ts";
import type { OpHelpers } from "./ops.ts";

const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** the fields a text or captions preset sets, and where it sits: a direction clears them before it applies its preset, so no field of the old style outlives it (a kept y would beat the new safe position, a kept box would sit under new light text) */
const STYLE = ["font", "font_size", "color", "stroke", "background", "shadow", "glow", "gradient", "uppercase", "enter", "exit", "rotation", "italic", "letter_spacing", "align", "line_height",
  "highlight_color", "highlight_bg", "style", "max_words", "position", "margin", "max_width", "x", "y"];
/** characters per second a title is read at: review's text_too_short rule */
const CPS = 15;
/** the seconds a shot must last for the titles attached to it to be read: each title's offset + reading time + its end offset */
function titleNeed(tl: { tracks: { clips: Clip[] }[] }, shot: Clip): number {
  let need = 0;
  for (const tr of tl.tracks) for (const c of tr.clips) {
    if (c.type !== "text" || c.attach_to !== shot.id || c.enabled === false) continue;
    const chars = [...String(c.text ?? "").replace(/\s+/g, " ").trim()].length;
    need = Math.max(need, Number(c.offset ?? 0) + Math.max(1, chars / CPS) + Number(c.end_offset ?? 0));
  }
  return Math.ceil(need * 1000 - 1e-6) / 1000; // up to the millisecond: review compares the exact reading time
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
            if (to > cur + 1e-6) { await h.call("trim_clip", p, tl, { id: c.id, duration: to }); row.length = "held to " + to + " s" + (to < target ? " (the source ends)" : ""); } else row.length = "kept: the source ends at " + r3(cur) + " s";
          } else {
            const cat = asset?.kind === "video" ? readCatalog(p.root, p.abs(asset.path)) : null, from = parseTime(c.in ?? 0);
            const at = cat ? bestWindow(cat, from, from + cur * sp, target * sp) : null;
            if (!cat) unindexed.add(c.asset);
            await h.call("trim_clip", p, tl, { id: c.id, in: at ?? from, duration: target });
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
      // typography: every title and captions clip on a drawn top-level track, placed inside the safe area of the canvas
      const texts: string[] = [];
      for (const tr of tl.tracks) if ((tr.kind ?? "video") !== "audio") for (const c of tr.clips) {
        if (!TEXTY.has(c.type) || c.enabled === false) continue;
        const path: string[] = Object.keys(c.keyframes ?? {}).filter((x) => x === "x" || x === "y");
        const clear = Object.fromEntries(STYLE.filter((k) => k in c && !path.includes(k)).map((k) => [k, null]));
        if (Object.keys(clear).length) await h.call("update_clip", p, tl, { id: c.id, set: clear });
        const set: Dict = c.type === "captions" ? { preset: d.caption } : { preset: d.text, ...(path.length ? {} : placed(d.text, String(c.text ?? ""), tl.settings.width, tl.settings.height)) };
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
        const kept = main.clips.map((c) => [c, c.duration, c.until_end] as const), tried: string[] = [];
        // a cut on every beat can leave a title too little time to read: the spacing widens (2x, 4x, 8x) until every attached title has its reading time
        beats = "not snapped";
        for (const every of [1, 2, 4, 8].map((m) => m * d.beats)) {
          let used = 0, expected = 0, failed = "";
          const retimed = new Set<string>();
          const left: string[] = [];
          for (const run of runs) {
            resolve(tl);
            const origin = clipStart(run[0]), next = main.clips[main.clips.indexOf(run[run.length - 1]) + 1];
            // snap_to_beats counts the first beat it is given as the start of the run: the beat at or after the run's start, or (a run that starts later in the cut) the start itself
            const rel = tb.map((t) => t - origin).filter((t) => t >= -1e-6);
            if (origin > 1e-6) rel.unshift(0);
            let snap: Dict;
            try { snap = await h.call("snap_to_beats", p, tl, { track: main.id, beats: rel, every, from: run[0].id, to: (next ?? run[run.length - 1]).id }); } catch (e) { if (!(e instanceof EditError)) throw e; failed = e.message; break; }
            for (const x of (snap.retimed as { id: string }[] | undefined) ?? []) retimed.add(x.id);
            used += Number(snap.beats_used); expected += run.length - (next ? 0 : 1); left.push(...((snap.kept_computed as string[] | undefined) ?? []));
          }
          if (failed) { for (const [c, dur, ue] of kept) { c.duration = dur; if (ue === undefined) delete c.until_end; else c.until_end = ue; } resolve(tl); beats = "not snapped: " + failed; break; }
          // a spacing is refused when a title would be too short to read, or a shot would be held past the end of its file (the picture would freeze: validation only warns)
          const short = chosen.filter((c) => clipDur(c) < titleNeed(tl, c) - 1e-6), over = chosen.filter((c) => overrun(tl, c) > 0.05);
          if (!short.length && !over.length) {
            // snap_to_beats chose the lengths of the shots it retimed; trim_clip applies them, so each shot's detached sound follows its picture (a split edit keeps
            // its offset). The others (not chosen, or computed) are left to their rules. First each retimed shot is fixed at its length as it was, while its sound
            // still matches it, so a length that follows the timeline's end does not move under the trims before it
            const snapped = main.clips.filter((c) => retimed.has(c.id)).map((c) => [c, c.duration] as const);
            for (const [c, dur, ue] of kept) { c.duration = dur; if (ue === undefined) delete c.until_end; else c.until_end = ue; }
            resolve(tl);
            for (const [c] of snapped) await h.call("trim_clip", p, tl, { id: c.id, duration: clipDur(c) });
            for (const [c, dur] of snapped) if (dur !== c.duration) await h.call("trim_clip", p, tl, { id: c.id, duration: dur });
            beats = "cuts on every " + every + " beat(s) of " + bed.map((c) => c.id).join(", ") + (every > d.beats ? " (wider than the direction's " + d.beats + ": a title needs time to be read)" : "")
              + (left.length ? "; off the beat, their length is computed: " + left.join(", ") : "")
              + (used < expected ? "; the bed's beats end after " + used + " cut(s): the last " + (expected - used) + " shot(s) keep their lengths, off the beat" : "");
            break;
          }
          if (over.length) { const held = over.map((c) => c.id + " would be held " + overrun(tl, c).toFixed(2) + " s"); for (const [c, dur, ue] of kept) { c.duration = dur; if (ue === undefined) delete c.until_end; else c.until_end = ue; } resolve(tl); beats = "not snapped: on the beats every " + every + " beat(s) " + held.map((x) => x + " past the end of its file (a frozen picture)").join(", ") + "; the shots keep their lengths"; break; }
          tried.push(every + ": " + short.map((c) => c.id).join(","));
          for (const [c, dur, ue] of kept) { c.duration = dur; if (ue === undefined) delete c.until_end; else c.until_end = ue; }
          resolve(tl);
          beats = "not snapped: at every " + tried.join("; ") + " a title would be too short to read";
        }
      }
      return { direction: a.name, shots: rows, titles: texts, music: music.map((t) => t.id), beats, ...(unindexed.size && { unindexed: [...unindexed], hint: "index_moments first to cut each shot to its best-measured window" }) };
    });
}

/** how far past the end of its file a video shot plays (seconds of the timeline); 0 when it fits, or is not a plain forward video */
function overrun(tl: Timeline, c: Clip): number {
  const a = tl.assets[c.asset];
  if (c.type !== "video" || a?.kind !== "video" || !(Number(a.duration) > 0) || c.loop || c.freeze || c.reverse || c.keyframes?.speed) return 0;
  return Math.max(0, parseTime(c.in ?? 0) + clipDur(c) * (Number(c.speed ?? 1) || 1) - Number(sourceLen(a, "video"))) / (Number(c.speed ?? 1) || 1); // the picture's end, not a longer sound's
}
