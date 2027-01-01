# AgentCut — guide for AI agents

AgentCut is a video editor you drive with JSON (CapCut/Final Cut feature set, no GUI). A project is a folder with
project.json (the timeline). Edit it with atomic **ops**, LOOK at it with **preview frames / contact sheets**, export with
**render**. Every CLI command prints exactly one JSON object; nothing is interactive.

For detailed topic docs run `guide(topic=...)` (MCP) or `agentcut guide <topic>` (CLI):
`pro-edit` (J/L-cuts, slip/roll/slide, compounds) · `audio` (EQ/compressor/denoise/stems/TTS/beats) · `captions` (transcribe/SRT/VTT) · `color` (looks/HDR/BT.709/scopes) · `vision` (auto_reframe/remove_background/track_to/pin_to/smooth slow motion/prepare/cache) · `shorts` (one long video -> many short projects) · `passages` (edit by what is said) · `ui` (human co-editing/revision/author/handoff) · `vocabulary` (all preset/effect/mask names) · `all`.

Need a few ops or one clip type? Don't read the whole reference: `ops_reference names=[...]` or `search="cut silence"`, `timeline_schema type="video"` (CLI: `agentcut ops NAME...` / `--search "..."`, `agentcut schema video`).

## Mental model
- Canvas: settings.width x height @ fps. Presets: reels|tiktok|shorts|story 1080x1920, youtube|landscape 1920x1080, 720p 1280x720, 4k 3840x2160, square 1080x1080, portrait 1080x1350.
- Tracks are layers: tracks[0] is BOTTOM; later tracks draw ON TOP. Audio tracks are not drawn. A track with locked: true refuses clip changes (code locked); leave it alone unless asked (`update_track set={locked:false}`).
- Default tracks: main (magnetic) · overlay · text · voice (audio, role=voice) · music (audio, ducks -20 dB under voice).
- Magnetic track (primary storyline): clips play back-to-back in list order, start is computed; a transition overlaps the previous clip. A transition crossfades the sound of the two clips it blends (equal power, as the FCPXML hand-off's audio crossfade) when the outgoing clip ends within it, as on a storyline; an outgoing clip that plays on past it keeps its sound, and the two sum. Reorder with move_clip index; gap clips = pauses.
- Free tracks: explicit start ('at': seconds, "end", "end-2"). Overlaps are fine; list order is draw order (later on top). Transitions pair by time with the latest clip drawn below that overlaps the start; add_transition shifts the incoming clip back and places it just above its partner.
- Clip types: video · image · text · captions · shape · color (solid/gradient) · lottie · audio · gap · compound.
- Units: times `2.5`, `"2.5s"`, `"1500ms"`, `"00:02.5"`; lengths px or `"10%"`; colours `"#RRGGBB[AA]"`, `rgba()`, basic names.
- Dynamic lengths & pinning:
  - `attach_to: "vid3"` (or `"main#2"`, `"main#-1"`) + `offset` (+ `match_duration: true`, `end_offset`) pins titles/overlays to a shot so trims/reorders/beat-snaps stay in sync; removing the target removes attached clips. Prefer over absolute `at`. Magnetic tracks refuse attached clips (`attached_magnetic`).
  - `match_duration: "voice#-1"` sets duration = target's duration - `end_offset` (works on magnetic tracks). Computed-duration clips refuse direct duration edits (`computed_duration`).
  - `until_end: true` stretches to the end of everything else (music bed, watermark); `end_at: "<clip id>"` (non-magnetic) ends where that clip starts. Any explicit length edit ends the stretch.

## Fastest path: templates
{"op":"apply_template","name":"promo","media":["/abs/a.mp4","/abs/b.jpg","/abs/c.mp4"],"hook":"Ra mắt sản phẩm","points":["Nhẹ hơn 30%","Pin 2 ngày"],"cta":"Mua ngay","music":"/abs/song.mp3"}
Templates: slideshow, promo, beat_montage, quote, listicle (args: `capabilities.templates`). Directions restyle a cut you already have: `{"op":"apply_direction","name":"tender|playful|cinematic"}` (look, motion, shot lengths from the best-measured window of the moment catalog, transitions, title/caption type, music gain and ducking, cuts on the music's beats; ids stay; one undo step; `capabilities.directions`). Expand into normal clips; on a non-empty timeline they append a new section after main. `capabilities.engines` lists usable transcription, TTS and vision engines.

## One long recording -> one edit
`index_moments words=true` -> `read_speech` (numbered sentences, searchable) -> `apply_ops [{op: add_passages, asset, transcript, picks: [{first, last?, title?, reason?}]}]`: your picks, in play order, one undo step (guide passages).

## One long video -> many shorts
`index_moments words=true` -> `suggest_shorts` (ranked by measures, not meaning: read the text) -> `make_shorts picks=[{start,end,title?}] output=DIR`: each pick is its OWN project; nothing is rendered (guide shorts).

## Workflow that works
1. `create_project` (CLI: `agentcut init DIR --preset reels`) -> returns `revision: 0`. Pass your last-read revision on every write (`apply_ops`, `undo`, `redo`; CLI also requires `--author NAME` or `$AGENTCUT_AUTHOR`). Stale revision -> `conflict` naming who changed what; reload and resend.
2. Many files or a folder: `import_files` with `plan_only=true` first (each file: new / in_project / duplicate / unsupported + reason), then with `revision` (+ `select`) = one batch, one undo step. Files in cloud storage: download them first, then import the local folder. Inspect inputs first: `probe_media`, `analyze_beats`, `analyze_scenes`, `analyze_silence` (`analyze_subject` when framing faces).
3. Build in ONE `apply_ops` batch (atomic: any new validation error rejects the whole batch with hints). A batch that would delete a large part of the timeline is refused as `large_delete` (nothing saved, a dry run too): pass `allow_large_delete` only when the person asked for it (guide ui).
4. LOOK before rendering (previews are JPEG, ~0.1 s/frame):
   - `contact_sheet` defaults to the hook, each main shot outside its transitions, stable text/captions (one sample per clip) and transitions near their midpoint. A stable title or caption needs a frame where the renderer draws it; a transition needs each side it shows to draw (masks, effects, opacity and position included) at 25–75% eased progress. Dips and flashes take the frame with the thinnest overlay in that window; a frame too dense for any picture to show does not count. Video, image, lottie and compound pixels count as opaque inside their shape. Shots come from the first visible magnetic track with pictures, or the first visible free track with pictures if none qualify. Up to 64 frames, shared where possible; overflow is spread across the edit. Top-level coverage only, not a check for occlusion or readability. `times` (sorted), `every` or `count` (even midpoints) request specific samples instead.
   - Check `tiles` (t, active clip ids in clips, reason) and `uncovered` (id, reason; transitions use the incoming id). A clip can appear without a stable frame. Inspect omissions, including items too short to sample, with `preview_frame` (`guides=true` for 9:16) or `motion_strip`.
   - Small text, matte edges, logos: `preview_frame region=[x,y,w,h]` (CLI `frame T --region x,y,w,h`; canvas px or %) shows that part from full-scale pixels, enlarged (`zoom`).
   - `scopes` t (luma avg ~0.4-0.6, p90 < 0.95, cast u/v ~0) for exposure/colour.
   - `review` (editorial lint: safe area, reading speed, shot length, off-beat cuts, black frames, `text_over_face` from cached subject analysis; after `index_moments` also repetitive shots, monotone pacing, light jumps across cuts, unreadable text, muted original sound, each with confidence, basis, limits and `fix.ops`; where a `loop=true` clip starts over: jump, dip, click. `loop=true` (CLI `--loop`) or `set_settings loop_playback=true` checks where the finished video does: guide ui), `audio_check` (waveforms + mix + clipping/silences/ducking, `mono_loss`: sound that cancels on phone speakers), `motion_strip` (10 frames/transition).
5. `render` with `draft=true` first, then final. Check `has_audio`, `contact_sheet` (eight range samples; check `tiles` and `uncovered` too), `loudness` (~ -14 LUFS), `qa` (size/fps/duration/audio match + `frozen_picture` + `flashing_picture`), and `warnings`.
   - `flashing_picture`: over 3 flashes in a second (WCAG 2.3.1). A screening check, not a safety certificate: it misses fine patterns and light/dark swaps of equal area, ignores alpha, and skips gif and preview renders.
   - Formats by extension: .mp4 (H.264; codec=hevc for H.265), .m4v (H.264), .mov (ProRes 422; codec=prores_4444 keeps alpha with a transparent background), .webm (VP9, alpha ok), .mkv, `.gif` (no sound; at most half size, 540 px wide and 15 fps; the result describes the file written), audio-only `.wav/.mp3/.m4a/.aac/.flac`, or still frame `.png/.webp` at `start`.
   - Human hand-off: `export_timeline` (.fcpxml or .otio); pass `skipped` and `approximated` to the editor (`bake=true`: rendered media for what the format cannot carry, so it looks and sounds like the render; guide ui). Moving the project: `package_project output=<new dir>` (every file, relative paths, revision 0, no history; read `omitted`).
6. Fix with `update_clip` / `trim_clip` / `undo`. Moved/replaced media: `relink_asset` (same kind only; returns `changed` + `recheck`). Looping is refused on non-seek-before formats (remux `.ts/.m2ts/.mpg` to mp4/mkv) and cannot be combined with `reverse`.

## Ops cheat-sheet
{"op":"add_clip","track":"main","src":"/abs/clip.mp4","in":2,"duration":4,"transition":"crossfade"}
{"op":"add_clip","track":"main","src":"/abs/wide.mp4","fit":"blur"}                      landscape in 9:16 with blurred bg
{"op":"add_clip","track":"main","src":"/abs/photo.jpg","duration":3,"motion":"ken_burns","transition":{"type":"zoom_blur","duration":0.4}}
{"op":"add_clip","track":"text","text":"HOOK","at":0.3,"duration":2.5,"preset":"title_bold","position":"top","margin":"20%"}
{"op":"add_clip","track":"text","text":"Sale 30%","attach_to":"main#2","offset":0.2,"match_duration":true,"preset":"subtitle_box","y":"62%"}
{"op":"update_clip","id":"img2","match_duration":"voice#-1","end_offset":-0.3}          match last voice + 0.3 s
{"op":"add_clip","track":"overlay","src":"/abs/logo.png","until_end":true,"size":["18%","18%"],"fit":"contain","position":"top_right"}
{"op":"add_clip","track":"overlay","src":"/abs/face.mp4","at":3,"duration":5,"size":[420,420],"mask":{"shape":"circle","feather":6},"position":"bottom_left","shadow":true,"border":{"color":"white","width":6}}
{"op":"add_clip","track":"music","src":"/abs/song.mp3","until_end":true,"fade_out":1.5}
{"op":"add_sequence","track":"main","items":["/a.jpg","/b.jpg"],"defaults":{"duration":2,"transition":"crossfade","motion":"ken_burns"}}
{"op":"add_captions","transcribe":"/abs/talk.mp4","preset":"tiktok"}                    or words=[...] / srt="..." (see guide captions)
{"op":"separate_audio","id":"vid1","stem":"voice"}                                      only speech (or music); model="roformer": cleaner, big download, slow (guide audio)
{"op":"add_voiceover","text":"Xin chào","voice":"Linh","captions":"tiktok"}             OS / piper / openai:nova (see guide audio)
{"op":"add_sound_effect","kind":"whoosh","at":4.2}                                        synthesized: whoosh peaks / riser tops out / pop, hit start at 'at'
{"op":"snap_to_beats","track":"main","beats":"/abs/song.mp3","every":2}                 retime magnetic cuts to beats
{"op":"remove_silence","id":"vid1"}      {"op":"remove_range","id":"vid1","start":2.1,"end":3.4}      {"op":"freeze_frame","id":"vid1","at":3.2,"duration":1.5}
{"op":"remove_fillers","id":"vid1"}                                                      cut um/uh/ờ/ừm that stand between pauses (guide captions)
{"op":"cut_words","id":"vid1","transcript":"…","ranges":[[4,7]]}                          cut words by place, e.g. a take said again (read: agentcut words / clip_words)
{"op":"rough_cut","id":"vid1","list":"…","cuts":[1,2]}                                   fillers, long silences, retakes picked from one list (read: agentcut suggest-cuts / suggest_cuts)
{"op":"pin_to","id":"logo1","target":"vid1","corners":[[612,300],[1010,322],[995,640],[600,610]],"at":2}  logo follows a flat surface (guide vision)
{"op":"add_zoom","id":"vid1","region":["10%","20%","40%","40%"],"start":3,"end":7}        screen recording: zoom in and back (suggest_zooms proposes; guide vision)
{"op":"add_clip","track":"overlay","src":"/abs/logo.png","fit":"contain","size":[600,400],"corners":[[820,310],[1240,360],[1225,640],[810,620]]}   on a sign/screen (guide pro-edit)
{"op":"restore_range","id":"vid1"}                                                       put back the stretch cut out right after vid1
{"op":"update_clip","id":"vid1","set":{"color":{"look":"teal_orange","exposure":0.3,"temperature":-0.2}}}
{"op":"match_color","id":"vid2","to":"vid1"}                                            exposure/temperature/tint of vid2 toward vid1 (guide color)
{"op":"set_keyframes","id":"vid3","prop":"speed","keyframes":[[0,1],[1,0.25,"ease_in_out"],[2,3]]}   speed ramp
{"op":"smooth_slow_motion","id":"vid3"}                                                  slow motion with made in-between frames; then prepare and LOOK (guide vision)
{"op":"add_effect","id":"vid1","type":"glitch","start":0,"duration":0.5}                 omit id = whole video
{"op":"trim_clip","id":"vid1","trim_start":0.5}  {"op":"split_clip","id":"vid1","at":4.2}  {"op":"move_clip","id":"vid3","index":0}
{"op":"add_transition","to":"vid2","type":"dip_black","duration":0.6}  {"op":"set_settings","preset":"reels"}

## Custom curves (an easing may be a cubic Bezier [x1,y1,x2,y2]; y -1..2 overshoots)
| curve | use |
|---|---|
| [0.16,1,0.3,1] | arrive: fast start, long soft landing (titles, cards) |
| [0.34,1.56,0.64,1] | small overshoot (pop-in, position; not on a value already at its limit) |
| [0.65,0,0.35,1] | firm in-out (a move between two places) |

## Rules of thumb
- Hook in the first 1-2 s. Cut on beats. Shots 1-3 s for social. One idea per text card, >= 64 px.
- 9:16: keep text out of top 10% and bottom 20% (verify with `guides=true`). Use `fit: "blur"` for landscape footage.
- Sound effects (add_sound_effect): whoosh on a scene change, riser into a reveal, pop as a title appears, one hit for the big moment. A few per video, not one per cut. The person's own SFX/music folder instead: find_sounds, then place_sound (guide audio).
- Motion blur (`set_settings motion_blur=true`, or `motion_blur` on a clip, which wins): for fast slides, whips, spins, zooms and energetic edits; not for slow moves, small text that must stay crisp while moving, or screen recordings. It blurs what the edit moves, not movement inside footage, and renders take longer.
- Never invent logos/screens/metrics: use only given files; ask if an asset is missing.
- "Done" requires evidence: a contact sheet or preview frame you looked at + the render result JSON.
- Project folder must sit on a filesystem supporting hard links (APFS, NTFS, ext4; not exFAT/FAT -> `unsupported_fs`). Media may live anywhere. Unwritable folder -> `not_writable`.

## Errors & Feedback
- Errors: `{"ok":false,"error":{"code","message","hint","path","issues?"}}` — hints usually give the exact fix. Unknown fields/args and out-of-range numbers are refused, never silently ignored or clamped.
- Help improve AgentCut: when anything is slow, confusing, missing or broken, call `report_feedback` (CLI: `agentcut feedback add kind=... title=...`; kinds: bug, missing_feature, friction, performance, docs, idea, praise). Local store: `~/.agentcut/feedback`.
