// Audio ops: add_sound_effect (a synthesized whoosh, riser, pop or hit, landing on a given moment); enhance_voice (one-shot voice chain on a clip or a whole track); align_sound (a clip's audible hit on a given moment); keep_sound (only chosen source ranges of a clip's own sound stay audible).
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atempo, AUDIO_FX_KEYS, DENOISE_STRENGTH, pitchFilters } from "./audiofx.ts";
import * as AN from "./analyze.ts";
import { beatsOnTimeline, musicClips } from "./layout.ts";
import { HIT_MAX } from "./sound.ts";
import { type Clip, clipDur, clipStart, type Dict, EditError, findClip, findTrack, isSpeech, linkedAudio, parseTime, resolve, type Timeline } from "./model.ts";
import type { Project } from "./project.ts";
import type { OpHelpers } from "./ops.ts";
import { ensureDir, lexists, writeFile } from "./safe-write.ts";
import { SFX, sfxLead, sfxLongestBy, sfxRequest, sfxWav } from "./sfx.ts";

export function registerAudioOps(h: OpHelpers) {
  /** the audio track a placed sound goes on ('sfx' unless named, made if missing): beside music and speech, never one of them */
  const effectTrack = (tl: Timeline, id: unknown) => {
    const tr = h.ensureTrack(tl, String(id ?? "sfx"), "audio");
    if (tr.kind !== "audio" || tr.magnetic || isSpeech(tr.role) || tr.role === "music") throw new EditError(`a sound effect cannot go on track '${tr.id}': it needs a non-magnetic audio track that is neither speech nor music`, "bad_value", "leave track out for the sfx track");
    tr.role ??= "sfx";
    return tr;
  };

  /** the music beat on the timeline nearest to t, at most a second away */
  const beatNear = (p: Project, tl: Timeline, t: number) => {
    resolve(tl);
    const beats = musicClips(tl).flatMap((c) => {
      if (c.reverse || c.loop || c.keyframes?.speed) throw new EditError(`on_beat cannot follow '${c.id}': it is reversed, looped or speed-ramped`, "unsupported", "pass at without on_beat");
      return beatsOnTimeline(c, AN.analysis(p, { kind: "beats", path: p.abs(tl.assets[c.asset].path) }).beats);
    });
    if (!beats.length) throw new EditError("on_beat needs music with beats on a track with role music", "no_beats", "add the music first, or pass at without on_beat");
    const near = beats.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b));
    if (Math.abs(near - t) > 1) throw new EditError(`no beat of the music is within 1 s of ${+t.toFixed(3)} s; the nearest is at ${+near.toFixed(3)} s`, "out_of_range", "pass a time the music plays at, or leave on_beat out");
    return near;
  };

  h.op("place_sound", "Put a short sound file (one of the person's sound folders: find_sounds; or any audio file) on timeline time `at` so that its audible hit, not its file start, lands there; a sound with no clear hit lands by its loudest sample (the result says which). on_beat=true: it lands on the beat of the timeline's music nearest to `at`. The clip goes on audio track 'sfx' (made if missing), beside music and speech, not ducked. The file is used where it is (package_project copies it). A music track or bed is not placed this way: add_clip track=music until_end=true.",
    { src: "audio file path", at: "timeline time of the hit: seconds, '00:02.5', 'end-2'", on_beat: "bool: snap at to the nearest music beat", track: "audio track (sfx)", volume: "linear gain (1)" }, async (p, tl, a) => {
      if (a.src === undefined || a.at === undefined) throw new EditError("place_sound needs src and at", "missing_arg", "e.g. {op:'place_sound', src:'/path/pop.wav', at: 3.2}");
      const asked = h.parseAt(tl, a.at);
      if (!(asked >= 0)) throw new EditError(`at must be a time of at least 0, got ${JSON.stringify(a.at)}`, "bad_value");
      const to = a.on_beat ? beatNear(p, tl, asked) : asked;
      const tr = effectTrack(tl, a.track);
      const clip = await h.call("add_clip", p, tl, { track: tr.id, src: String(a.src), at: 0, ...(a.volume === undefined ? {} : { volume: a.volume }) });
      const [, , c] = findClip(tl, clip.id), asset = tl.assets[c.asset];
      if (c.type !== "audio") throw new EditError(`place_sound needs an audio file; ${a.src} is ${c.type}`, "bad_type");
      if (Number(asset.duration) > HIT_MAX) throw new EditError(`${a.src} is ${asset.duration} s long: a song or bed has no one moment to place`, "bad_value", "add_clip track=music src=... until_end=true");
      const res = AN.analysis(p, { kind: "hits", path: p.abs(asset.path), from: 0, to: HIT_MAX, filters: [] });
      const clear = res.hits.length ? res.hits.reduce((b, x) => (x.peak_db > b.peak_db ? x : b)) : null, hit = clear?.at ?? res.loudest;
      const head = Math.max(0, hit - to);
      if (head > res.audible_from + 1e-3) throw new EditError(`the hit is ${+hit.toFixed(3)} s into the file, so it cannot land at ${+to.toFixed(3)} s without cutting sound off its start`, "out_of_range", `use at >= ${+(hit - res.audible_from).toFixed(3)}`);
      const start = +Math.max(0, to - hit).toFixed(6);
      if (head > 1e-6) await h.call("trim_clip", p, tl, { id: c.id, trim_start: +head.toFixed(6) });
      await h.call("move_clip", p, tl, { id: c.id, at: start });
      return { clip: c.id, track: tr.id, asset: c.asset, start, lands_at: +to.toFixed(6), ...(a.on_beat ? { asked: +asked.toFixed(6) } : {}), hit: clear ? "clear" : "loudest", lead: +hit.toFixed(6), trimmed: +head.toFixed(6) };
    });

  h.op("add_sound_effect", "Add a sound effect synthesized on this machine (no downloads, no rights to clear) so that it lands on timeline time `at`: a whoosh peaks there (for a cut or transition), a riser tops out there (building up to a reveal for duration seconds, then dying away in 0.2 s), a pop starts there (a title or sticker appears), a low hit starts there (the big moment). No align_sound needed. The clip goes on audio track 'sfx' (made if missing), which plays beside music and speech and is not ducked; volume, fades and trims work as on any audio clip. A whoosh or riser needs room before `at` for its lead: a time too early is refused (out_of_range) with the longest duration that fits. Use few: one per idea, not one per cut.",
    { kind: Object.entries(SFX).map(([k, v]) => `${k} (${v.min}-${v.max} s, default ${v.def})`).join(" | "), at: "timeline time it lands: seconds, '00:02.5', 'end-2'", duration: "length in seconds; a riser's is its build-up (default per kind)", variation: "1-99: another take of the same effect (1)", pitch: "semitones -12..12 (0): higher is brighter", track: "audio track (sfx)" }, async (p, tl, a) => {
      const { kind, duration, variation, pitch } = sfxRequest(a);
      if (a.at === undefined) throw new EditError("add_sound_effect needs at: the time the effect lands", "missing_arg", `e.g. {op:'add_sound_effect', kind:'${kind}', at: 3.2}`);
      const at = h.parseAt(tl, a.at), lead = sfxLead(kind, duration);
      if (!(at >= 0)) throw new EditError(`at must be a time of at least 0, got ${JSON.stringify(a.at)}`, "bad_value");
      if (at < lead - 1e-6) {
        const fits = Math.floor(sfxLongestBy(kind, at) * 100) / 100;
        throw new EditError(`a ${duration} s ${kind} lands ${+lead.toFixed(3)} s after it starts, so it cannot land at ${+at.toFixed(3)} s`, "out_of_range",
          `use at >= ${+lead.toFixed(3)}${fits >= SFX[kind].min ? `, or duration <= ${fits}` : ""}`);
      }
      const tr = effectTrack(tl, a.track);
      const wav = sfxWav(kind, duration, variation, pitch);
      // named by what made it, so the same request finds the same file; a file of that name with other bytes is left alone
      const media = ensureDir(p.root, join(p.root, "media")), base = `sfx-${kind}-${Math.round(duration * 1000)}ms-v${variation}${pitch ? `-p${pitch}` : ""}`;
      const name = (i: number) => join(media, `${base}${i ? `-${i}` : ""}.wav`);
      const same = (f: string) => { const st = lstatSync(f, { throwIfNoEntry: false }); return !!st?.isFile() && st.size === wav.length && readFileSync(f).equals(wav); };
      let i = 0;
      while (lexists(name(i)) && !same(name(i))) i++;
      const file = name(i);
      if (!same(file)) { writeFile(file, wav, p.root); p.stage(file); }
      const clip = await h.call("add_clip", p, tl, { track: tr.id, src: file, at: +Math.max(0, at - lead).toFixed(6) });
      return { clip: clip.id, track: tr.id, kind, start: +Math.max(0, at - lead).toFixed(6), lands_at: +at.toFixed(6), duration, path: p.rel(file) };
    });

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

  h.op("align_sound", "Place an audio clip so that its audible hit (a click, an impact, the loudest point of a whoosh, a first word), not its file start, lands on timeline time `to`: the part the clip plays is measured to 1 ms. It moves the clip (move_clip); peak_db is the hit's level before volume and fades. With several hits the first clear one counts (the others are listed in other_hits); range picks a stretch. A hit asked earlier than its lead trims the head, only if that head is silent. A sound with no clear hit (music bed, steady noise, silence) is refused.",
    { id: "audio clip id or ref", to: "timeline time of the hit: seconds, '00:02.5', 'end-2'", range: "[start, end] source seconds to take the hit from (default: all the clip plays)" }, async (p, tl, a) => {
      if (a.id === undefined || a.to === undefined) throw new EditError("align_sound needs id and to", "missing_arg", "e.g. {op:'align_sound', id:'aud1', to: 3.2}");
      const [tr, , c] = findClip(tl, h.resolveRef(tl, String(a.id)));
      if (c.type !== "audio") throw new EditError(`align_sound needs an audio clip; '${c.id}' is ${c.type}`, "bad_type", c.type === "video" ? `detach_audio id=${c.id} first, then align the audio clip` : "pick an audio clip");
      if (tr.magnetic) throw new EditError(`'${c.id}' is on magnetic track '${tr.id}', where starts follow the order`, "magnetic", `move_clip id=${c.id} track=<a non-magnetic audio track> first`);
      const odd = c.reverse ? "reverse" : c.loop ? "loop" : c.keyframes?.speed ? "keyframes.speed" : c.stem ? "stem" : null;
      if (odd) throw new EditError(`align_sound cannot measure '${c.id}' with ${odd}: the file is not played as it is`, "unsupported", `update_clip id=${c.id} set={${odd === "keyframes.speed" ? "keyframes" : odd}: null} first`);
      const to = h.parseAt(tl, a.to);
      if (!(to >= 0)) throw new EditError(`to must be a time of at least 0, got ${JSON.stringify(a.to)}`, "bad_value");
      resolve(tl);
      const speed = Number(c.speed ?? 1) || 1, sr = Number(tl.settings.sample_rate ?? 48000), r6 = (x: number) => +x.toFixed(6), path = p.abs(tl.assets[c.asset].path);
      let range: [number, number] | undefined;
      if (a.range !== undefined) {
        if (!Array.isArray(a.range) || a.range.length !== 2) throw new EditError("range must be [start, end] source seconds", "bad_value");
        range = [parseTime(a.range[0], "range"), parseTime(a.range[1], "range")];
        if (!(range[0] >= 0 && range[1] > range[0])) throw new EditError("range: end must be after start, both >= 0", "bad_value");
      }
      /** the hits of what the clip plays now, at its own speed and pitch: `at` is seconds from its head, `src` the source second */
      const measure = () => {
        const cin = parseTime(c.in ?? 0), pitch = Number(c.pitch ?? tr.pitch ?? 0);
        const res = AN.analysis(p, { kind: "hits", path, from: r6(cin), to: r6(cin + clipDur(c) * speed), filters: [...atempo(speed), ...(pitch ? [`aresample=${sr}`, "apad=pad_dur=0.1", ...pitchFilters(pitch, sr), `atrim=duration=${clipDur(c)}`] : [])] });
        return { ...res, hits: res.hits.map((x) => ({ ...x, src: cin + x.at * speed })) };
      };
      const res = measure();
      const found = res.hits.filter((x) => !range || (x.src >= range[0] && x.src < range[1]));
      if (!found.length) throw new EditError(`'${c.id}' has no clear hit${range ? " in that range" : ""}: nothing rises sharply out of the rest and dies away`, "no_hit", "a music bed, a steady sound or silence has no one moment to place; put it with move_clip at=..., or give range around the sound you mean");
      let hit = found[0], others = found.slice(1), trimmed = 0;
      // a time stretch that starts elsewhere moves the transient a little: what is left is measured again, and cut once more if the hit still falls late
      for (let n = 0; n < 4 && hit.at - to > 1e-3; n++) {
        const head = hit.at - to;
        if (trimmed + head > res.audible_from + 1e-3) throw new EditError(`the hit is ${r6(hit.at + trimmed)}s into '${c.id}', and the head that would have to be cut holds sound`, "out_of_range", `the earliest the hit can land without losing sound is ${+(hit.at + trimmed - res.audible_from).toFixed(3)}s; or trim_clip id=${c.id} yourself`);
        await h.call("trim_clip", p, tl, { id: c.id, trim_start: head });
        trimmed += head;
        const again = measure().hits;
        if (!again.length) throw new EditError(`'${c.id}' has no clear hit once its head is cut`, "no_hit", "ask for a later moment, so the head can stay");
        const near = (x: number) => again.reduce((b, y) => (Math.abs(y.src - x) < Math.abs(b.src - x) ? y : b));
        [hit, others] = [near(hit.src), others.map((o) => near(o.src))];
      }
      const start = Math.max(0, r6(to - hit.at));
      await h.call("move_clip", p, tl, { id: c.id, at: start });
      resolve(tl);
      const at = clipStart(c);
      if (Math.abs(at - start) > 1e-3 || hit.at > clipDur(c)) throw new EditError(`'${c.id}' cannot be placed there: its start or length follows another clip`, "computed_duration", `remove end_at or match_duration from ${c.id} first`);
      return { id: c.id, start: r6(at), hit_at: r6(at + hit.at), lead: r6(hit.at), peak_db: hit.peak_db, trimmed: r6(trimmed), other_hits: others.map((x) => r6(at + x.at)) };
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
