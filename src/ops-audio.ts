// Audio ops: enhance_voice (one-shot voice chain on a clip or a whole track); keep_sound (only chosen source ranges of a clip's own sound stay audible).
import { AUDIO_FX_KEYS, DENOISE_STRENGTH } from "./audiofx.ts";
import { type Clip, type Dict, EditError, findClip, findTrack, linkedAudio, parseTime } from "./model.ts";
import type { OpHelpers } from "./ops.ts";


export function registerAudioOps(h: OpHelpers) {
  h.op("enhance_voice", "Clean up speech in one step: denoise (noise floor measured per clip) + high-pass 80 Hz + voice-clarity EQ + de-ess + voice compressor, " +
    "and normalize (-16 LUFS) per clip. id: a video/audio clip (a video with detached audio enhances every piece of that audio), or track: every clip on it " +
    "(e.g. track='voice'). Overwrites those fields; tweak them afterwards with update_clip/update_track. strength 0..1 scales the denoise.",
    { id: "clip id or ref ('main#0')", track: "track id (instead of id)", strength: `denoise 0..1 (${DENOISE_STRENGTH})` }, (p, tl, a) => {
      if ((a.id === undefined) === (a.track === undefined)) throw new EditError("enhance_voice needs exactly one of 'id' or 'track'", "missing_arg", "e.g. {op:'enhance_voice', track:'voice'} or {op:'enhance_voice', id:'aud1'}");
      const strength = a.strength ?? DENOISE_STRENGTH;
      if (typeof strength !== "number" || strength < 0 || strength > 1) throw new EditError("strength must be a number 0..1", "bad_arg", "0.5 is a good default; 1 = strongest noise removal");
      const chain: Dict = { denoise: strength, eq: ["voice_clarity", "de_ess"], compressor: "voice", normalize: true };
      if (a.track !== undefined) {
        const tr = findTrack(tl, a.track);
        // the track carries the chain: per-clip parts apply to every clip, eq/compressor process the track mix once
        for (const k of AUDIO_FX_KEYS) delete tr[k];
        Object.assign(tr, chain);
        return { track: tr.id, set: chain, clips: tr.clips.filter((c) => c.type === "audio" || c.type === "video").map((c) => c.id) };
      }
      const [, , c] = findClip(tl, h.resolveRef(tl, String(a.id)));
      if (c.type !== "audio" && c.type !== "video") throw new EditError(`enhance_voice needs a video or audio clip; '${c.id}' is ${c.type}`, "bad_type");
      const targets = linkedAudio(tl, c).map(([, x]) => x); // every piece of a video's detached audio
      if (!targets.length) {
        if (c.muted) throw new EditError(`'${c.id}' is muted, so there is no audio to enhance`, "muted", `unmute it first: update_clip id=${c.id} muted=false`);
        if (c.type === "video" && !tl.assets[c.asset]?.has_audio) throw new EditError(`'${c.id}' has no audio stream`, "no_audio");
        targets.push(c);
      }
      for (const x of targets) Object.assign(x, chain);
      return { clips: targets.map((x) => x.id), set: chain };
    });

  h.op("keep_sound", "Keep only these source ranges of a clip's own sound audible (e.g. the moments find_moments found: a bark, a laugh) and lower the rest: " +
    "writes keyframes.volume (replacing any) with a short fade at each edge. ranges are source seconds of the media, as find_moments gives them. outside_db: the level " +
    "of the rest (default: silent; e.g. -18 keeps it as a bed). A video with detached audio gates that audio. On a voice/dialogue track, music ducks only where the sound is kept.",
    { id: "video or audio clip id or ref", ranges: "[[start, end], ...] source seconds", outside_db: "-60..0 dB (default: silent)", fade: "s at each edge (0.05)" }, (p, tl, a) => {
      if (!Array.isArray(a.ranges) || !a.ranges.length) throw new EditError("keep_sound needs ranges: [[start, end], ...] in source seconds", "missing_arg", "e.g. ranges=[[0.6, 1.4]] (find_moments gives each moment's start and end)");
      const src = a.ranges.map((r: unknown, i: number) => {
        if (!Array.isArray(r) || r.length !== 2) throw new EditError(`ranges[${i}] must be [start, end]`, "bad_value");
        const s = parseTime(r[0], "start"), e = parseTime(r[1], "end");
        if (!(s >= 0 && e > s)) throw new EditError(`ranges[${i}] ${s}-${e}: end must be after start, both >= 0`, "bad_value");
        return [s, e] as [number, number];
      });
      const outside = a.outside_db === undefined ? 0 : Number(a.outside_db);
      if (a.outside_db !== undefined && !(outside >= -60 && outside <= 0)) throw new EditError("outside_db must be -60..0", "bad_value", "omit it to silence the rest");
      const gain = a.outside_db === undefined ? 0 : +(10 ** (outside / 20)).toFixed(4), fade = a.fade === undefined ? 0.05 : Number(a.fade);
      if (!(fade >= 0 && fade <= 1)) throw new EditError("fade must be 0..1 s", "bad_value");
      const [, , c] = findClip(tl, h.resolveRef(tl, String(a.id)));
      if (c.type !== "audio" && c.type !== "video") throw new EditError(`keep_sound needs a video or audio clip; '${c.id}' is ${c.type}`, "bad_type");
      const targets = linkedAudio(tl, c).map(([, x]) => x);
      if (!targets.length) {
        if (c.muted) throw new EditError(`'${c.id}' is muted, so there is no sound to keep`, "muted", `unmute it first: update_clip id=${c.id} muted=false`);
        if (c.type === "video" && !tl.assets[c.asset]?.has_audio) throw new EditError(`'${c.id}' has no audio stream`, "no_audio");
        targets.push(c);
      }
      const out: Dict[] = [];
      let kept = 0;
      for (const x of targets) {
        if (x.reverse || x.loop || x.keyframes?.speed || x.freeze) throw new EditError(`'${x.id}' plays its source reversed, looped, ramped or frozen: its source ranges are not one span`, "unsupported", "keep_sound works on a clip that plays its source forwards at one speed");
        const r = gate(x, src, gain, fade);
        kept += r.kept;
        out.push({ id: x.id, kept: r.kept, replaced: !!x.keyframes?.volume });
        x.keyframes = { ...x.keyframes, volume: r.kfs };
      }
      if (!kept) throw new EditError(`none of the ranges plays in '${c.id}'`, "not_in_clip", "pass source seconds within the clip's in-point and its in-point + duration x speed (on_timeline in find_moments names the clips that play a moment)");
      return { clips: out, outside_db: a.outside_db === undefined ? null : outside };
    });
}

/** the shortest edge: the keyframes' own resolution (their times are rounded to the millisecond) */
const EDGE = 0.001;
/** volume keyframes (clip time) that play the source ranges at 1 and the rest at gain, with fade-long ramps outside each range; kept = ranges that play in the clip */
function gate(c: Clip, src: [number, number][], gain: number, fade: number) {
  const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0), dur = parseTime(c.duration ?? 0), r3 = (x: number) => Math.round(x * 1000) / 1000;
  fade = Math.max(fade, EDGE); // coincident keyframes would merge into one that ramps across the whole gap: an edge is at least one keyframe step (1 ms) long
  const local = src.map(([s, e]) => [Math.max(0, (s - cin) / speed), Math.min(dur, (e - cin) / speed)] as [number, number]).filter(([s, e]) => e > s + 1e-6).sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of local) { const l = merged.at(-1); if (l && s - fade <= l[1] + fade) l[1] = Math.max(l[1], e); else merged.push([s, e]); }
  const kfs: [number, number][] = [];
  const put = (t: number, v: number) => { t = r3(Math.min(dur, Math.max(0, t))); const l = kfs.at(-1); if (l && l[0] >= t - 1e-9) { if (v > l[1]) l[1] = v; } else kfs.push([t, v]); };
  if (!merged.length || merged[0][0] > 1e-6) put(0, gain);
  for (const [s, e] of merged) { if (s > 1e-6) put(s - fade, gain); put(s, 1); put(e, 1); if (e < dur - 1e-6) put(e + fade, gain); }
  if (kfs.length === 1) kfs.push([r3(dur), kfs[0][1]]);
  return { kfs, kept: merged.length };
}
