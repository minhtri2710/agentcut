// Core agent guide (regenerated into AGENTS.md by `bun run docs`) + on-demand topic references (`guide(topic)` / `agentcut guide <topic>`).
// Zero external imports (the src modules it reads import no package): tests/launchers.ts runs `bun run docs` in a tree without node_modules.

import { LOOKS, looksDoc } from "./color.ts";
import { FEEDBACK_KINDS } from "./feedback-kinds.ts";
import { DEFAULT_FILLERS } from "./fillers.ts";
import { AUDIO_FORMATS, extsOf, INTERCHANGE_FORMATS, INTERCHANGE_NAMES, STILL_FORMATS, SUB_FORMATS, subtitlesDoc, videoFormatsDoc } from "./formats.ts";
import { presetsDoc } from "./schema.ts";

const GUIDE_TOPICS: Record<string, string> = {
  "pro-edit": `
## Pro editing (Final Cut style)
{"op":"detach_audio","id":"vid2"}                  video audio -> its own clip on the 'dialogue' track, connected (stays in sync)
{"op":"attach_audio","id":"vid2"}                  the reverse: sound and its processing back on the video (refused with the field named if a J/L-cut or slip moved it)
{"op":"j_cut","id":"main#1","seconds":0.8}         B's audio starts 0.8 s before its picture (auto-detaches)
{"op":"l_cut","id":"main#0","seconds":1,"crossfade":0.3}   A's audio runs 1 s over B
  -> check result.under (clips still audible underneath) and fade/lower them. split_clip/trim_clip keep detached audio in sync.
  Splitting the detached audio clip leaves a video with several audio pieces: split_clip, duplicate_clip, slip_clip and enhance_voice on the video handle every piece; the other ops that follow the audio refuse it (audio_pieces), so edit a piece by its id.
{"op":"slip_clip","id":"vid2","by":0.5}            different part of the source, same place on the timeline
{"op":"roll_edit","id":"vid1","by":-0.3}           move the cut between vid1 and the next clip (total length unchanged)
{"op":"slide_clip","id":"vid2","by":0.4}           move a clip between its neighbours (they absorb it)
   roll_edit and slide_clip refuse a cut whose edited clips have keyframes.speed (unsupported): remove the speed ramp first; these edits do not rebase speed curves.
   split_clip of a speed-ramped video: the right half starts at the source second the ramp reached and keeps the whole curve in its own time (keys before its head at negative times); a freeze clip's halves hold its frame. freeze_frame holds the frame the clip shows at 'at' (reverse, ramp, freeze).
{"op":"make_compound","ids":["main#1","main#2","txt1"],"name":"intro"}   group clips into ONE compound clip (move/trim/fade/mask/effects as a unit)
{"op":"expand_compound","id":"cmp1"}                put the clips back (each placed clip/gap gets group {id:"cmp1",name,track}); the compound's volume/muted/enabled go to its clips; effects, opacity and other layer fields (also until_end, pending, a transition off a storyline or with nothing back on it) are refused (layer_properties: clear them first)
{"op":"make_compound","from":"cmp1"}                regroup: takes every clip/gap stamped group.id "cmp1" (also after split_clip), same id + name, clears the stamps; rebuild inner groups before outer ones (inner_expanded); a rebuilt inner compound rejoins its outer group (group.parent)
  -> magnetic-track clips must be contiguous; the first id picks the track. Nested clips can't be edited by id: expand, edit, regroup (from, not ids; duplicate_clip drops the stamp). Nested audio is mixed (compound volume/muted apply) at compound speed 1. Nested captions are exported as subtitles (export_captions, render subtitles=true) at compound speed 1 only; validate warns on a retimed compound that holds audio or captions.
`.trim(),

  audio: `
## Audio (pro) & Voiceover
Clip fields (video/audio): denoise true|0..1 · eq "voice_clarity"|"low_cut"|"de_ess" or bands [{type:"high_pass",f:80},{type:"peak",f:3000,gain:3,q:1}, low_pass, low_shelf, high_shelf, de_ess] · compressor "voice"|"music"|"gentle" or {type,threshold,ratio,attack,release,makeup,knee} · pan -1..1 · pitch semitones -12..12 (duration unchanged; formants shift with it) · normalize true (-16 LUFS) | LUFS. The final mix is still loudness-normalised (settings.loudness, -14) after all of this.
{"op":"enhance_voice","track":"voice"}             denoise + high-pass + voice EQ + de-ess + compressor + normalize for every clip on the track
{"op":"enhance_voice","id":"main#0","strength":0.8}  one clip (a video with detached audio enhances its audio clip, or every piece of it)
{"op":"align_sound","id":"aud1","to":3.2}                  put the clip's audible hit (not its file start) on 3.2 s; returns lead, peak_db, start
{"op":"add_sound_effect","kind":"riser","at":6,"duration":2}  synthesized whoosh|riser|pop|hit on track sfx, already aligned (no align_sound): whoosh peaks, riser tops out (duration is its build-up), pop and hit start at 'at'; variation 1-99 is another take, pitch -12..12; hear one with agentcut sfx KIND -o a.wav. Whoosh for a scene change, riser before a reveal, pop for a title, one hit for the big moment; most cuts need none
- The person's own sounds (their folders, for every project; only read, never written): find_sounds query="tieng go" (agentcut sounds add DIR, then sounds find WORDS). Words match file names, subfolders and tags, accents optional; nothing recognises a sound, so it is a 'whoosh' only if named or tagged so. Measured per file: seconds, lufs, kind (one_shot|loop|music|bed: music needs a detected pulse, so some songs are 'bed'), brightness, tempo_bpm, hit {at, clear}. A search measures new files for about 20 s and then answers: while its remaining is above 0, run it again (nothing is measured twice) before concluding that a sound is not there. Use each result's op: {"op":"place_sound","src":"/…/knock.wav","at":3.2,"on_beat":true} lands the hit (not the file start) on 3.2 s, or on the music's beat nearest to it; music/bed: add_clip track=music until_end=true, then snap_to_beats if cuts should follow. Files stay where they are (like imports): package_project copies the used ones; a moved or unplugged folder leaves media missing (relink_asset). Use the person's folder when they ask for their sounds or it holds what is wanted; else add_sound_effect. AgentCut does not know the licence of those files: whether they may be published is the person's to answer.
{"op":"keep_sound","id":"vid1","ranges":[[0.5,1.4]],"outside_db":-18}  only those source ranges of the clip's own sound stay up (volume keyframes; default: rest silent); a voice/dialogue track ducks music only there
- Sound moments: index_moments measures each file's first audio stream (level, onsets, spectrum, clipping, LUFS); find_moments tags transient/tonal/noise/rhythm/clipped/quiet, a sound event is its own moment with a keep_sound op and sound.speech heard|none heard|unchecked. A detection is never identified: a bark or voice is known only from annotate_moment or a transcript (index_moments words=true, local whisper only).
{"op":"separate_audio","id":"vid1","stem":"voice"}   only the speech of a clip's sound (stem music: the rest); AI separation (Spleeter 2 stems) computed by prepare, cached, like remove_background (models 2 x 39 MB, allow_download); the stems add up to the source. Both parts: duplicate_clip the audio clip (detach_audio a video first), stem voice on one and music on the other, then lower or duck the music. A video with detached audio sets it on its audio clips; detach/attach move stem with the sound.
{"op":"update_track","id":"music","set":{"eq":"low_cut","compressor":"music","pan":-0.2}}   track = bus: eq/compressor/pan process the track mix once; denoise/normalize/pitch on a track apply to each of its clips that does not set its own.
{"op":"add_voiceover","text":"Xin chào các bạn","voice":"Linh","captions":"tiktok"}
  voice picks the TTS provider: "Linh" (OS voice) | "piper" / "piper:/abs/vi.onnx" (env AGENTCUT_PIPER_MODEL) | "openai:nova" (OpenAI-compatible /v1/audio/speech: env AGENTCUT_TTS_URL, AGENTCUT_TTS_KEY, AGENTCUT_TTS_MODEL); default provider env AGENTCUT_TTS_PROVIDER. list_voices (CLI: agentcut voices) shows available providers. Each sentence is synthesized separately so captions follow real sentence timing.
  Outside the timeline: tts (CLI: agentcut tts "text" -o out.wav [--voice V] [--rate WPM]) writes speech to a file.
{"op":"snap_to_beats","track":"main","beats":"/abs/song.mp3","every":2}
  beats: audio path or asset id (analysed inside the batch), list of seconds, or .json with top-level "beats" list (CLI: agentcut beats F --full > beats.json; cut lists where count > beats.length are refused as bad_beats). every >= 1, offset >= 0 (whole numbers). Each retimed clip (not kept_computed) must span > 0.05 s.
`.trim(),

  captions: `
## Captions & Subtitles
{"op":"add_captions","words":[{"text":"Hello","start":0,"end":0.4}],"preset":"tiktok"}   or "srt":"/abs/subs.srt" / "transcribe":"/abs/talk.mp4"
- Captions place themselves (add_captions and add_voiceover captions, when you give no position/x/y/margin): after the whole batch each clip is checked by review's own rules, clear of the app UI and of faces in CACHED subject analyses (nothing is analysed here), and keeps the preset's place when that passes; else it moves, with fewer words a page or smaller type when there is no room (font_size / max_words you gave stay). The result says what changed (place), what is still wrong (unclear) and which pictures were not checked (unchecked: run analyze_subject or prepare, then suggest_layout), also as warnings. A place you gave is kept and only warned about. Pictures or analyses added in a later batch move nothing: run review.
- transcribe of media played by timeline clips maps each word via start + (word - in) / speed (follows in-points, trims, speed, remove_silence); unplayed words are dropped; one captions clip covers the asset and 'at' is refused. Clips with speed ramp, reverse, freeze, loop or inside a compound are listed in 'unmapped'. Detached audio maps through the audio pieces. Media no clip plays keeps media seconds from 'at'.
- Captions end 0.3 s after the last word, capped at the last clip playing the media (unmapped: media/range end; add_voiceover: voice clip).
- Captions record 'timed_for' (starts relative to the captions clip): moving captions together with their clips is fine; validate warns if captions moved alone or the clips playing the asset changed. Transcript captions require a non-magnetic track.
- "transcribe_range":[start,end] (media seconds) transcribes only that stretch. Silences (>= 0.4 s below -35 dB, or 6 dB over steady hiss/room tone, never a steady tone/hum) are stripped before whisper (skipped_leading reports leading seconds stripped; 0.25 s gap between speech pieces). A music lead-in is not silence: pass the speech range explicitly.
- remove_fillers cuts filler words out of a video/audio clip: {"op":"remove_fillers","id":"vid1","words":["um","like"],"language":"en"}. The file's word transcript (saved words are reused unless language is given) says which words are fillers; words REPLACES the default list (${DEFAULT_FILLERS.join(" ")}); "à", "ừ", "thì", "là", "like", "er" have meanings and are cut only when named. Matching is by whole word, ignoring case and punctuation. The cut is not the transcript's word times (too rough): it is the stretch of sound between two pauses (>= 0.08 s) that belongs to the filler alone, and fillers said together are cut together. The level counted as a pause follows the file's loudness, and under noise or music with no pauses nothing is cut. Result: removed (text, timeline start/end before the cut), removed_seconds, and left_in: fillers heard but not cut (text, id, near: roughly when to listen, in seconds after the cut). near is the speech engine's approximate time, not a place to cut: a range taken from it cuts other speech. Like remove_silence it leaves captions already on the timeline as they are (validate warns for transcribed captions): caption after cutting. Two limits: speech engines, Whisper especially, often leave fillers out of the transcript, and those cannot be found; a filler run into the word before or after it, with no pause, is left in.
- Outside the timeline: transcribe (CLI: agentcut transcribe F [--language L] [--model M] [--start S --end S]). Whisper sound notes ([Music], (laughs), ♪) and bracketed speech are stripped.
- Subtitles export: export_captions (CLI: agentcut captions -o subs${extsOf(SUB_FORMATS, " | subs")}) writes cues in timeline time; render subtitles=true (CLI --subtitles) muxes a soft subtitle track (${subtitlesDoc()}).
`.trim(),

  color: `
## Colour Management, HDR & Grading
- Matching two shots: {"op":"match_color","id":"vid2","to":"vid1","region":["40%","20%","20%","30%"],"to_region":[...]} sets color exposure/temperature/tint (other grade fields kept) from what the renderer draws. Without regions it compares whole pictures: an estimate, held to exposure ±1.2, temperature ±0.6, tint ±0.35. Regions must show the same person or object. confidence "low" (a bound reached, or much difference left) means different content: look, and undo if worse. Takes several seconds.
- Grading (decode-time, video/image, after filters): {"op":"update_clip","id":"vid1","set":{"color":{"look":"teal_orange","exposure":0.3,"temperature":-0.2,"vibrance":0.4,"lift":[0,0,0.05],"gain":[0.05,0,-0.03],"curves":{"master":[[0,0.03],[0.5,0.55],[1,1]]},"hsl":{"blues":{"saturation":-0.3}}}}}
- Looks: ${looksDoc(" | ")}.
- Scopes: scopes t (CLI: agentcut scopes 2.5) = waveform + vectorscope + histogram + stats (luma avg ~0.4-0.6, p90 < 0.95 = no clipping; cast u/v ~0 = neutral).
- Output tagging: video outputs (not .gif) are tagged BT.709, limited range, made with that matrix.
- Source matrix rule (YUV pixel formats only; RGB/palette/GIF bypass matrix tagging; import_media records pix_fmt): read with asset's color_space tag (bt709, smpte170m, bt470bg, bt2020nc...), or "unknown" -> bt2020nc when primaries convert from BT.2020, else BT.709 for HD (short side >= 720 or long side >= 1280) and BT.601 below. Video decoding selects the first non-cover-art video stream.
- HDR / BT.2020 conversion: PQ (smpte2084), HLG (arib-std-b67; untagged primaries read as BT.2020) and BT.2020 primaries with an SDR curve convert to BT.709, in videos and in stills that carry those tags (AVIF, HEIC, PNG cICP), before filters/crop/grade in renders, previews, inspect and background-removal mattes. HDR is shown as on a 203-nit SDR display (BT.2100 HLG display mapping; PQ rolled off into 1000 nit first, BT.2390): highlights roll off smoothly instead of clipping, hues hold, out-of-gamut colours are compressed toward grey. PQ/HLG go through a generated 33-point 3D LUT in the user cache (~/.cache/agentcut/luts). A quick Play or a drag converts after the resize; exact frames, scopes and exports convert at full size. UI thumbnails and subject/track/analyze_scenes analyses read unconverted pixels.
- Warnings: validate and render warn on unconverted sources (log/linear/smpte428 transfer, P3/V-Gamut primaries, PQ/HLG on non-bt2020nc matrix, or BT.2020 with an unsupported curve).
`.trim(),

  vision: `
## AI vision (optional: needs uv; results cached in .agentcut/cache)
{"op":"auto_reframe","id":"vid1","smooth":0.8}     16:9 shot in 9:16: smoothed keyframes.focus_x/focus_y follow face (YuNet, confidence score) else most salient region; jumps at source shot changes, never pans across one
{"op":"remove_background","id":"vid2","model":"u2net_human_seg"}   alpha matte (cached, deterministic); off=true removes it; rvm_mobilenetv3 (15 MB, weights GPL-3.0, in capabilities.matte_models) keeps a person's matte temporally steady in video
{"op":"track_to","id":"txt1","target":"vid1","box":[400,600,200,200],"at":2}   overlay follows object in canvas-px box at timeline time 'at' (no box = follow subject); writes x/y keyframes + attach_to; a box is tracked only within its source shot: elsewhere the follower holds still and result.untracked lists where (split_clip it there, track_to each part)
- Targets must have a static layout (no position/rotation/motion/speed ramp/hflip/vflip/stabilize); missing uv -> missing_dependency.
- Downloads require explicit consent: models (matte 5-179 MB, face 0.23 MB, Spleeter stems 2 x 39 MB) and Python 3.12/3.13 are fetched only with allow_download=true (CLI: prepare --allow-download / subject --allow-download); otherwise model_not_cached. AgentCut fetches models itself and verifies pinned sha256 + byte size; helper never downloads. Prepare --status lists models_to_download. ORT_DISABLE_TELEMETRY=1 is set on onnxruntime children; uv runs with --no-config (use UV_* env vars).
- Ops record clip.pending (pending=true, prepare_needed=true) and return immediately. Run prepare (CLI: agentcut prepare --author NAME; MCP: prepare -> job_id, poll render_status, cancel_job to stop). Preview and video render fail fast with not_prepared until prepare finishes (audio-only renders and audio_check need only separate_audio stems).
- analyze_subject with a project open caches in that project (auto_reframe reuses it for matching range/fps); without a project caches in user cache. Read result.subject (face|saliency|mixed|none) and result.warnings.
- Text placement: suggest_layout (CLI: layout [--ids t1] [--protect JSON] [--preview]) proposes one place per text/captions clip (vertical or landscape) clear of the subject in cached subject analyses (run analyze_subject first; nothing is computed; a face box from a human-face detector, else the salient point), protected regions [x,y,w,h] 0..1 with start/end, the app UI and other texts, with WCAG contrast >= 3 for a fill with no box/outline; small gains never move a text. Result: per clip ok|move|no_fit|skipped, reason, notes (uncertainty, unchecked clips), ops to apply_ops (one undo step); preview writes before|after pictures.
- Moments: index_moments (CLI: moments index [--words] [--subjects]) measures each media file once per version (shots, sharpness, motion, light, sound, near-duplicates; job, low priority); find_moments query="..." tags=[face, static, quiet, transient...] (EN/VI) returns source ranges with quality, confidence, exclusions, signals, provenance, on_timeline and the add_clip to insert. Words match annotate_moment labels {asset, start, end, label}, transcript words and file names only: no visual concept model, so label what you see.
- Storage: agentcut cache [info] | cache prune [--max-mb N] [--older-than 7d] [--area cache|previews|proxies|shared] [--dry-run] (MCP: cache). info lists by owner and kind: user (media, renders, fonts, history: never removed), cache (.agentcut/cache: mattes, stems, analyses, transcripts (words), moment catalogs (moments)), previews/, tmp, shared (user cache, for every project: proxies, luts (HDR conversion), analyses (made with no project open), each removable and refused if linked; models, never removed; helper_runs: vision run dirs a gone process left), with referenced, stale and reclaimable, and warnings when the project's cache and previews pass 5 GB (nothing is removed for it). prune removes generated files only (stale first, then unreferenced, oldest first; referenced only under max_mb, last: prepare rebuilds mattes, stems and analyses, but a transcript needs the engine again and a catalog index_moments). --area proxies and --area shared (LUTs and analyses of the user cache) clean what every project shares, only when named and whole (no --max-mb or --older-than); it is made again when needed. Transcripts and catalogs of the timeline's files are referenced; while any of its media files is missing (drive unplugged, folder renamed) all of them are, since they cannot be matched. A matte, stem set or pending analysis of a missing file cannot be told from the others of its kind (they are named by content), so all cached files of that kind that no present file accounts for are kept, even under max_mb; info and prune list the files in missing_media. They are used again when the file is back as the same version (path, inode, size, times: a renamed folder put back keeps it, as does a drive mounted again under another device number that keeps its file numbers; a file itself renamed and back does not). A file an open reader holds stays (listed in held). previews/ auto-capped by AGENTCUT_PREVIEWS_MAX_MB (default 200), proxies by AGENTCUT_PROXY_MAX_MB (1024). prune (not --area shared), render and prepare sweep dead-process scratch in .agentcut/tmp and the user cache's helper-runs. prune leaves files open in another process (Windows) and lists them in in_use.
`.trim(),

  shorts: `
## Shorts: one long video -> many separate projects (fully offline)
1. \`index_moments words=true\` (CLI: agentcut moments index --words) once: saves each source's words, pictures and sound.
2. \`suggest_shorts\` (CLI: shorts suggest [--asset ID] [--min 15] [--max 60] [--limit 10]): non-overlapping runs of whole sentences with text, reasons, warnings and signals (words_per_second, speech_db, dead_air 0..1, picture_quality 0..1, opens question|number|null, start_in_pause, end_in_pause, other_shot {start, end}: seconds of another shot seen at an edge or null, faults [{name, share}]). An edge with a shot change in the quiet beside it is moved to it. A level is measured over a step of 1/16 s, so a shot change up to one step inside the sound (a source that cuts sound and picture together) takes the edge too: the warning then says a word may lose its beginning or ending, and start_in_pause/end_in_pause is false. Warnings are {code, args, message}: message is the readable text. The ranking is a heuristic over these measures and knows nothing of meaning: read each text, and choose your own stretches when they are better.
3. \`make_shorts picks=[{start,end,title?}] output=DIR\` (CLI: shorts make --picks JSON -o DIR [--asset ID] [--preset shorts] [--captions PRESET|off]; MCP: a job, poll render_status): one new project folder per pick, at most 50, named by its title. An end that would cut into sound moves to a measured pause within 1 s (asked and used are reported). An end of your own pick is not moved for a shot change; a warning says when another shot shows. warnings, framing.why, captions.off and captions.unchecked are {code, args, message}. Captions come from the saved words and are placed clear of the face below and of the app UI (one place for the whole clip, fewer words or smaller type if need be; captions.place says what changed from the preset, captions.unchecked why faces were not looked at, a warning when no place is clear). The subject is followed only if uv and the face model are already there, else fit blur (framing says why).
- Times are seconds of the SOURCE FILE: edits made on the source project's timeline are not applied. The source project is not changed; media are referenced where they are, not copied.
- Nothing is rendered: open each project (agentcut ui DIR lists them), look, edit, then render. A failed short is listed in failed and the others are made; cancel keeps the finished ones.
- In \`agentcut ui\`: Media > Moments > Make shorts (suggest, read, play, choose, edit title and times, create, open).
`.trim(),

  ui: `
## Working alongside a human (agentcut ui)
- \`agentcut ui [DIR] [--port 4810]\` serves a local web UI on 127.0.0.1 (on a folder with no project: a dashboard to open, create or duplicate projects, where a project's server stops after 30 min with no tab open and nothing running, and opening it from the dashboard starts it again at a new address; in a project: timeline, viewer, form/JSON inspector, keyframes, compounds, media pool with drag-and-drop upload into media/ up to AGENTCUT_UPLOAD_MAX_MB (default 4096; 0 = no limit; larger files fail with too_large — import by path instead), library of looks/effects/transitions/text/captions/templates with rendered previews, transcript panel with remove_range cuts and one-click remove_fillers (marks what it will cut and what it leaves in), review & undo-history panels, EN/VI switch, and an agent chat panel).
- Chat panel drives a local agent CLI (claude, pi, omp, devin) against an agentcut MCP server locked to the open project (AGENTCUT_LOCK_PROJECT=1). The CLI runs in a private temp folder, not in the project: project-level settings of these CLIs do not apply, and the agent gives file paths as absolute paths. The panel names the model each answer came from, as the CLI reports it (claude, pi, omp; nothing for a CLI that reports none), and warns when it changes within a conversation, or, for pi, when it is not the defaultProvider/defaultModel of pi's settings.json (pi can fall back to another provider at startup, and a resumed session keeps that model); nothing is blocked. Opt-in "Review each edit" (off by default): each apply_ops batch waits in the panel with its validation and changes until the person approves it (applied once, on the revision it was proposed for, as the agent: one undo step) or rejects it (error code \`rejected\`); an edit to the project meanwhile, Stop, or the call going away expires it (\`conflict\` / \`aborted\`), and undo, redo and prepare are forbidden in that session. propose_alternatives offers 2 to 4 labelled batches on one revision instead: the panel shows each one's change, validation and a picture beside the current one, and the person can watch and hear each whole version (and the project as it is), all of it or a stretch, drawn as a preview video with its length, loudness and output checks (nothing is saved by watching; one draw at a time; the takes go with the edit; a file a version plays that changed since it was shown is a \`conflict\`); the person chooses one (only it applies, one undo step; the result names it in \`chosen\`) or rejects all, and the others are dropped (in memory only, never saved). Outside review mode it is \`forbidden\`. Plain CLI and MCP sessions are unchanged.
- UI edits land in the same project.json with author "you"; always re-read (info / project_info) before planning more edits.
- Revision, history cap & author rules:
  - Every history-writing call requires the last-read revision (CLI --revision N; MCP revision; init/create_project return 0; dry runs, read-only calls and prepare do not). Stale revision -> code "conflict" naming who changed what (details.changes); nothing changes. undo needs no revision only while project.json is damaged.
  - Undo and redo stacks each keep at most 100 entries; when a write drops older entries, the result reports history_dropped and history_hint.
  - Chat context: a message sent from the chat panel carries the clips selected in the page and the in/out range, shown before sending and in the log, so "this" or "here" name them. It is context, not a limit; the person's words win when they name something else. The agent is told to change only what was mentioned and to pass those ids as only.
  - Change only what was asked: apply_ops / propose_alternatives only=[clip ids] (CLI apply/op --only ID,ID; --only= for additions alone) lists the existing clips a batch may change. A batch that edits, removes (also by removing what a clip is attached to), moves to another track or reorders any other clip, rewrites its saved start (a free-track ripple), or changes what it plays (relink_asset), settings, an existing track or a marker is refused (out_of_scope; nothing is saved). Allowed: new clips, tracks and markers, the new pieces of a split, and clips that only shift on a magnetic track or follow the edit (attach_to, match_duration, until_end, end_at). Naming a compound covers what is inside it.
  - Large deletions: apply_ops and CLI apply / op / rm refuse (large_delete; nothing is saved and no revision is used; a dry run says the same) a batch after which at least 3 clips that are half of all clips, or half of their total seconds, are gone, counted again over clips with media alone. Judged on the resulting timeline, whatever the ops: a clip is gone when neither its id nor its material (overlapping source of the same file, the same text or content; any captions for captions) remains (an id that now points at another file does not count as kept, except through relink_asset), so moves, splits, trims, renames, compounds, detached sound, remove_silence / remove_fillers and remade captions do not count. If the person asked for the deletion, resend with allow_large_delete=true (CLI --allow-large-delete), or list every deleted clip in only; else narrow the batch. The person's own edits in the editor, undo/redo and batches they approve in review mode are not stopped.
  - Say why: apply_ops why (CLI apply/op --why TEXT; one line, up to 500 chars) is kept with the history entry and shown to the person in the History panel; apply_direction and apply_template record their own when you give none. Give it for any edit whose reason is not obvious from its ops.
  - Every history entry records an author (1-64 plain chars; "you" and "unknown" are reserved). CLI requires --author NAME or $AGENTCUT_AUTHOR (dry-run and prepare included); MCP uses its declared client name (fallback "mcp"); UI uses "you". undo/redo list {label, author, movedBy?, why?}; history lists the newest 20 of each stack as {label, author, movedBy?, why?, revision (of the state the entry holds), time?} plus total {undo, redo} and cap.
- Hand-off to a human editor: export_timeline (CLI: agentcut export -o edit${extsOf(INTERCHANGE_FORMATS, " | edit")}; MCP format=${INTERCHANGE_NAMES.join("|")}). Exports cuts, in-points, crossfades, constant speed, titles, connected clips, and volume (FCPXML only; OTIO keeps volume as metadata). Report result.skipped and result.approximated to the human.
`.trim(),

  vocabulary: `
## Vocabulary
- transitions: crossfade, dip_black, dip_white, flash, glitch, zoom, zoom_blur, spin, circle, blur, slide_*, push_*, wipe_*
- enter/exit: fade, pop, bounce, flip, slide_*, zoom_in, zoom_out, wipe_*, blur, drop, spin, typewriter (text), words (text)
- shutter (motion blur): settings.motion_blur or a clip's motion_blur (true|false; the clip wins): a 180 degree shutter over keyframes, enter/exit, motion and transitions
- motion: ken_burns, ken_burns_out, zoom_slow, pan_left/right/up/down, pulse, float, sway, shake
- effects (clip or whole video, optional start/duration window; flash: at + duration): glitch, rgb_split, flash, grain, zoom_blur, vignette, vhs, letterbox, strobe (its default 8 Hz is over the flash limit, see qa), blur, bw, invert, hue, brightness, contrast, saturate
- color (video/image): look (${Object.keys(LOOKS).join("|")}), exposure, contrast, saturation, vibrance, temperature/tint (-1..1), lift/gamma/gain [r,g,b] -1..1, curves {master|r|g|b: [[x,y],..]}, hsl {reds|yellows|greens|cyans|blues|magentas|all: {hue, saturation, lightness}}
- filters (decode-time, video/image, before color): eq, lut (.cube), chromakey, stabilize, denoise, sharpen, vignette, blur, grayscale, hflip, vflip
- masks: rect, circle, ellipse, heart, star, linear, mirror (+ feather, invert, x, y, width, height, angle)
- layout: position+margin ('8%', or 'x y') or x/y (centre); fit cover|contain|fill|none|blur; size [w,h]; focus [fx,fy] (0..1 after crop); radius; border; shadow; blend; opacity
- compositions (add_composition name params; update_composition id params): kinetic_title (text, unit grapheme|word, stagger, color, outline, size), photo_reveal (src*, caption, frame, tilt), lower_third (name*, role, accent): data-only groups of ordinary layers in one compound with ids <id>_<layer>; reveal: {unit, stagger, duration, ease, rise} on a text clip brings its letters or words in one by one
- text presets: title_bold, subtitle_box, neon, gradient, lower_third, quote, typewriter, sticker, outline, cinematic
- caption presets: tiktok, bold_pop, pill, clean, reveal, neon (styles: karaoke | word | reveal | line)
- keyframes: x y scale scale_x scale_y rotation opacity blur volume speed (video only, 0.1..8, speed must be 1/absent, no detached audio) focus_x focus_y; easings linear ease_in ease_out ease_in_out back_out bounce_out elastic_out spring_out hold
- custom easing (a custom curve): a cubic Bezier [x1,y1,x2,y2] wherever a name goes (keyframes, enter/exit/transition \`ease\`, reveal \`ease\`), as CSS cubic-bezier: x1,x2 0..1; y1,y2 -1..2 (outside 0..1 overshoots). Refused when it takes opacity, volume, speed, scale, focus or blur past its limit. On exit the curve runs backwards in time. Splits and trims keep the motion exactly.
`.trim(),
};

export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS);

/** Return the core guide, one topic guide, or "all" topics combined. Returns null for an unknown topic. */
export function guideText(topic?: string): string | null {
  if (!topic) return GUIDE.trim();
  const key = topic.trim().toLowerCase();
  if (key === "all") return [GUIDE.trim(), ...Object.values(GUIDE_TOPICS)].join("\n\n");
  return Object.hasOwn(GUIDE_TOPICS, key) ? GUIDE_TOPICS[key] : null;
}

export const GUIDE = `
# AgentCut — guide for AI agents

AgentCut is a video editor you drive with JSON (CapCut/Final Cut feature set, no GUI). A project is a folder with
project.json (the timeline). Edit it with atomic **ops**, LOOK at it with **preview frames / contact sheets**, export with
**render**. Every CLI command prints exactly one JSON object; nothing is interactive.

For detailed topic docs run \`guide(topic=...)\` (MCP) or \`agentcut guide <topic>\` (CLI):
\`pro-edit\` (J/L-cuts, slip/roll/slide, compounds) · \`audio\` (EQ/compressor/denoise/stems/TTS/beats) · \`captions\` (transcribe/SRT/VTT) · \`color\` (looks/HDR/BT.709/scopes) · \`vision\` (auto_reframe/remove_background/track_to/prepare/cache) · \`shorts\` (one long video -> many short projects) · \`ui\` (human co-editing/revision/author/handoff) · \`vocabulary\` (all preset/effect/mask names) · \`all\`.

Need a few ops or one clip type? Don't read the whole reference: \`ops_reference names=[...]\` or \`search="cut silence"\`, \`timeline_schema type="video"\` (CLI: \`agentcut ops NAME...\` / \`--search "..."\`, \`agentcut schema video\`).

## Mental model
- Canvas: settings.width x height @ fps. Presets: ${presetsDoc()}.
- Tracks are layers: tracks[0] is BOTTOM; later tracks draw ON TOP. Audio tracks are not drawn. A track with locked: true refuses clip changes (code locked); leave it alone unless asked (\`update_track set={locked:false}\`).
- Default tracks: main (magnetic) · overlay · text · voice (audio, role=voice) · music (audio, ducks -20 dB under voice).
- Magnetic track (primary storyline): clips play back-to-back in list order, start is computed; a transition overlaps the previous clip. A transition crossfades the sound of the two clips it blends (equal power, as the FCPXML hand-off's audio crossfade) when the outgoing clip ends within it, as on a storyline; an outgoing clip that plays on past it keeps its sound, and the two sum. Reorder with move_clip index; gap clips = pauses.
- Free tracks: explicit start ('at': seconds, "end", "end-2"). Overlaps are fine; list order is draw order (later on top). Transitions pair by time with the latest clip drawn below that overlaps the start; add_transition shifts the incoming clip back and places it just above its partner.
- Clip types: video · image · text · captions · shape · color (solid/gradient) · lottie · audio · gap · compound.
- Units: times \`2.5\`, \`"2.5s"\`, \`"1500ms"\`, \`"00:02.5"\`; lengths px or \`"10%"\`; colours \`"#RRGGBB[AA]"\`, \`rgba()\`, basic names.
- Dynamic lengths & pinning:
  - \`attach_to: "vid3"\` (or \`"main#2"\`, \`"main#-1"\`) + \`offset\` (+ \`match_duration: true\`, \`end_offset\`) pins titles/overlays to a shot so trims/reorders/beat-snaps stay in sync; removing the target removes attached clips. Prefer over absolute \`at\`. Magnetic tracks refuse attached clips (\`attached_magnetic\`).
  - \`match_duration: "voice#-1"\` sets duration = target's duration - \`end_offset\` (works on magnetic tracks). Computed-duration clips refuse direct duration edits (\`computed_duration\`).
  - \`until_end: true\` stretches to the end of everything else (music bed, watermark); \`end_at: "<clip id>"\` (non-magnetic) ends where that clip starts. Any explicit length edit ends the stretch.

## Fastest path: templates
{"op":"apply_template","name":"promo","media":["/abs/a.mp4","/abs/b.jpg","/abs/c.mp4"],"hook":"Ra mắt sản phẩm","points":["Nhẹ hơn 30%","Pin 2 ngày"],"cta":"Mua ngay","music":"/abs/song.mp3"}
Templates: slideshow, promo, beat_montage, quote, listicle (args: \`capabilities.templates\`). Directions restyle a cut you already have: \`{"op":"apply_direction","name":"tender|playful|cinematic"}\` (look, motion, shot lengths from the best-measured window of the moment catalog, transitions, title/caption type, music gain and ducking, cuts on the music's beats; ids stay; one undo step; \`capabilities.directions\`). Expand into normal clips; on a non-empty timeline they append a new section after main. \`capabilities.engines\` lists usable transcription, TTS and vision engines.

## One long video -> many shorts
\`index_moments words=true\` -> \`suggest_shorts\` (ranked by measures, not meaning: read the text) -> \`make_shorts picks=[{start,end,title?}] output=DIR\`: each pick is its OWN project; nothing is rendered (guide shorts).

## Workflow that works
1. \`create_project\` (CLI: \`agentcut init DIR --preset reels\`) -> returns \`revision: 0\`. Pass your last-read revision on every write (\`apply_ops\`, \`undo\`, \`redo\`; CLI also requires \`--author NAME\` or \`$AGENTCUT_AUTHOR\`). Stale revision -> \`conflict\` naming who changed what; reload and resend.
2. Many files or a folder: \`import_files\` with \`plan_only=true\` first (each file: new / in_project / duplicate / unsupported + reason), then with \`revision\` (+ \`select\`) = one batch, one undo step. Files in cloud storage: download them first, then import the local folder. Inspect inputs first: \`probe_media\`, \`analyze_beats\`, \`analyze_scenes\`, \`analyze_silence\` (\`analyze_subject\` when framing faces).
3. Build in ONE \`apply_ops\` batch (atomic: any new validation error rejects the whole batch with hints). A batch that would delete a large part of the timeline is refused as \`large_delete\` (nothing saved, a dry run too): pass \`allow_large_delete\` only when the person asked for it (guide ui).
4. LOOK before rendering (previews are JPEG, ~0.1 s/frame):
   - \`contact_sheet\` defaults to the hook, each main shot outside its transitions, stable text/captions (one sample per clip) and transitions near their midpoint. A stable title or caption needs a frame where the renderer draws it; a transition needs each side it shows to draw (masks, effects, opacity and position included) at 25–75% eased progress. Dips and flashes take the frame with the thinnest overlay in that window; a frame too dense for any picture to show does not count. Video, image, lottie and compound pixels count as opaque inside their shape. Shots come from the first visible magnetic track with pictures, or the first visible free track with pictures if none qualify. Up to 64 frames, shared where possible; overflow is spread across the edit. Top-level coverage only, not a check for occlusion or readability. \`times\` (sorted), \`every\` or \`count\` (even midpoints) request specific samples instead.
   - Check \`tiles\` (t, active clip ids in clips, reason) and \`uncovered\` (id, reason; transitions use the incoming id). A clip can appear without a stable frame. Inspect omissions, including items too short to sample, with \`preview_frame\` (\`guides=true\` for 9:16) or \`motion_strip\`.
   - Small text, matte edges, logos: \`preview_frame region=[x,y,w,h]\` (CLI \`frame T --region x,y,w,h\`; canvas px or %) shows that part from full-scale pixels, enlarged (\`zoom\`).
   - \`scopes\` t (luma avg ~0.4-0.6, p90 < 0.95, cast u/v ~0) for exposure/colour.
   - \`review\` (editorial lint: safe area, reading speed, shot length, off-beat cuts, black frames, \`text_over_face\` from cached subject analysis; after \`index_moments\` also repetitive shots, monotone pacing, light jumps across cuts, unreadable text, muted original sound, each with confidence, basis, limits and \`fix.ops\`), \`audio_check\` (waveforms + mix + clipping/silences/ducking, \`mono_loss\`: sound that cancels on phone speakers), \`motion_strip\` (10 frames/transition).
5. \`render\` with \`draft=true\` first, then final. Check \`has_audio\`, \`contact_sheet\` (eight range samples; check \`tiles\` and \`uncovered\` too), \`loudness\` (~ -14 LUFS), \`qa\` (size/fps/duration/audio match + \`frozen_picture\` + \`flashing_picture\`), and \`warnings\`.
   - \`flashing_picture\`: over 3 flashes in a second (WCAG 2.3.1). A screening check, not a safety certificate: it misses fine patterns and light/dark swaps of equal area, ignores alpha, and skips gif and preview renders.
   - Formats by extension: ${videoFormatsDoc()}, \`.gif\` (no sound; at most half size, 540 px wide and 15 fps; the result describes the file written), audio-only \`${Object.keys(AUDIO_FORMATS).join("/")}\`, or still frame \`${STILL_FORMATS.join("/")}\` at \`start\`.
   - Human hand-off: \`export_timeline\` (${extsOf(INTERCHANGE_FORMATS, " or ")}); pass \`skipped\` and \`approximated\` to the editor. Moving the project: \`package_project output=<new dir>\` (every file, relative paths, revision 0, no history; read \`omitted\`).
6. Fix with \`update_clip\` / \`trim_clip\` / \`undo\`. Moved/replaced media: \`relink_asset\` (same kind only; returns \`changed\` + \`recheck\`). Looping is refused on non-seek-before formats (remux \`.ts/.m2ts/.mpg\` to mp4/mkv) and cannot be combined with \`reverse\`.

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
{"op":"add_voiceover","text":"Xin chào","voice":"Linh","captions":"tiktok"}             OS / piper / openai:nova (see guide audio)
{"op":"add_sound_effect","kind":"whoosh","at":4.2}                                        synthesized: whoosh peaks / riser tops out / pop, hit start at 'at'
{"op":"snap_to_beats","track":"main","beats":"/abs/song.mp3","every":2}                 retime magnetic cuts to beats
{"op":"remove_silence","id":"vid1"}      {"op":"remove_range","id":"vid1","start":2.1,"end":3.4}      {"op":"freeze_frame","id":"vid1","at":3.2,"duration":1.5}
{"op":"remove_fillers","id":"vid1"}                                                      cut um/uh/ờ/ừm that stand between pauses (guide captions)
{"op":"update_clip","id":"vid1","set":{"color":{"look":"teal_orange","exposure":0.3,"temperature":-0.2}}}
{"op":"match_color","id":"vid2","to":"vid1"}                                            exposure/temperature/tint of vid2 toward vid1 (guide color)
{"op":"set_keyframes","id":"vid3","prop":"speed","keyframes":[[0,1],[1,0.25,"ease_in_out"],[2,3]]}   speed ramp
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
- 9:16: keep text out of top 10% and bottom 20% (verify with \`guides=true\`). Use \`fit: "blur"\` for landscape footage.
- Sound effects (add_sound_effect): whoosh on a scene change, riser into a reveal, pop as a title appears, one hit for the big moment. A few per video, not one per cut. The person's own SFX/music folder instead: find_sounds, then place_sound (guide audio).
- Motion blur (\`set_settings motion_blur=true\`, or \`motion_blur\` on a clip, which wins): for fast slides, whips, spins, zooms and energetic edits; not for slow moves, small text that must stay crisp while moving, or screen recordings. It blurs what the edit moves, not movement inside footage, and renders take longer.
- Never invent logos/screens/metrics: use only given files; ask if an asset is missing.
- "Done" requires evidence: a contact sheet or preview frame you looked at + the render result JSON.
- Project folder must sit on a filesystem supporting hard links (APFS, NTFS, ext4; not exFAT/FAT -> \`unsupported_fs\`). Media may live anywhere. Unwritable folder -> \`not_writable\`.

## Errors & Feedback
- Errors: \`{"ok":false,"error":{"code","message","hint","path","issues?"}}\` — hints usually give the exact fix. Unknown fields/args and out-of-range numbers are refused, never silently ignored or clamped.
- Help improve AgentCut: when anything is slow, confusing, missing or broken, call \`report_feedback\` (CLI: \`agentcut feedback add kind=... title=...\`; kinds: ${FEEDBACK_KINDS.join(", ")}). Local store: \`~/.agentcut/feedback\`.
`;
