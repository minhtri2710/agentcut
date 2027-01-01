# Backlog

Open items only; closed ones live in Git history. "Decided against" is the one exception: it stays so that those ideas are not proposed again. Paths under logs/, ci/, probes/ and *.md evidence files are in the project bot's files dir, not in the repo.

Features are in the order to take them; the owner may change it. The old PRs named here (#164, #165) are source material, not for merging as they are: they stay open until their replacement is merged, and the owner is asked before each is closed.

## Features

- [ ] publish-kit - a folder ready to upload, and chapters (old PR #165)
  For: handing over everything a video site asks for.
  Today: render writes the video or a still picture, export_captions writes .srt / .vtt, and a timeline holds markers. There is no publish folder and no chapter output.
  Missing: video, cover, title, description and captions in one folder, and YouTube chapters mapped through the edit (cut or moved speech included). It never uploads.
  Done when: one call makes the folder from one revision and the chapter times match the finished video.
- [ ] timeline-templates - save a stretch of an edit and reuse it (rest of old PR #164)
  For: intros, lower thirds and end cards used in many videos.
  Today: apply_template offers built-in templates, and make_compound groups clips inside one project. The other half of #164, baked media in FCPXML / OTIO export, is done (#240).
  Missing: saving a stretch as a template and inserting it in another project, still editable.
  Done when: a saved stretch inserts in a second project with its clips editable and its sound intact.

## Known limits

Worth fixing some day.

- [ ] pin-occlusion - nothing hides a pinned overlay behind something passing in front of its surface.
  Done when: a hand or a person in front of a pinned sign covers the overlay.
- [ ] pin-blur - pin_to on strong motion blur: on the footage not used for tuning, corner error p95 5.5 px at 1920x1080 and 54 of 72 frames followed (the rest reported not followed).
  Done when: real blurred footage shows whether it matters, and the misses that matter are fixed.
- [ ] pin-speed-4k - a large pinned 4K video costs about 300 ms a frame (Apple M2, 1920x1080 canvas): the source is decoded at full size because a smaller decode lost fine detail.
  Done when: 4K pins draw clearly faster with no loss that can be seen.
- [ ] track-loop - track_to and auto_reframe read a looped target straight through its source, not as it plays after it starts over (pin_to refuses this).
  Done when: they follow what is drawn or refuse.
- [ ] pin-preview-text - at a reduced preview scale a pinned text is about one preview pixel narrower per side than the same text unpinned (its padding rounds to device pixels); full-scale renders match.
  Done when: pinning a text moves nothing at any scale.
- [ ] zoom-suggestions - suggest_zooms is measured only on synthetic screen recordings (scripts/zoom-recordings.ts). It misses a menu that opens over a playing video, and on footage that is not a screen recording its suggestions are not to be trusted.
  Done when: measured on real screen recordings, and the misses and false zooms that matter are found.
- [ ] zoom-preview - the web dialog previews a zoom as one still of its middle, not the movement.
  Done when: the move can be watched before it is applied.
- [ ] review-messages-vi - the messages of the review panel's findings are English in the Vietnamese UI.
  Done when: each finding reads in the page's language.
- [ ] jl-at-removal - a J- or L-cut at a removed stretch keeps hard sound edges (no 5 ms fades), and restore_range then refuses with audio_misaligned.
  Done when: such a join does not click, and the stretch can be restored or the refusal is no longer needed.
- [ ] color-match-areas - the web picker ("Pick areas to compare") measures one moment per clip, where match_color by default measures five, and it refuses a box under about 1.8% of the picture; an open picker does not notice a media file replaced in place; a match that changes nothing still adds a history entry.
  Done when: a small or noisy box is measured reliably, a replaced file is noticed, and a no-change match leaves history alone.
- [ ] rough-cut-pauses - the rough cut proposes a pause meant for effect like dead air (2 of 16 silences proposed on its held-out set); a filler with no pause beside it is not proposed, and listening plays the file's own sound without the clip's speed, level or effects.
  Done when: real material shows which of these matter, and those are fixed.
- [ ] rough-cut-settings - the web list always uses the default pause lengths and filler words; only the CLI and MCP change them.
  Done when: a person who needs other values can set them where the list is.
- [ ] takes-recall - take detection misses a restart that goes on differently, most two-word stutters and an abandoned second attempt; Whisper often writes a sentence said twice only once, which leaves nothing to find.
  Done when: measured on real speech, and the misses that matter are found.
- [ ] loop-check-misses - the loop check does not tell one skipped frame from motion, or see a small object that jumps on a still picture.
  Done when: both are reported without new false findings.

- [ ] passage-edges - where a passage's edge has no measurable pause (music or noise as loud as the voice, a beat that fills the pauses) it follows word times and may clip a word (said as a *_unmeasured warning); an unpunctuated line whose words are timed late can put the word before a pause in the next passage, with no warning. Seen once with whisper.cpp base on a Vietnamese system voice: the text moved, the sound did not.
  Done when: real recordings show how often either happens, and those that matter are fixed.
- [ ] passage-page - the web page plays a passage's source sound only (no picture, at most 30 s a press), and picks not yet added are lost when the page is reloaded.
  Done when: a person says which of these gets in the way, and it is fixed.
- [ ] shorts-dialog-removed - the "Make shorts" dialog keeps its suggested stretches when their video is removed: the source list then names another video above them (by the code; Create refuses the missing asset).
  Done when: stretches are shown only under the video they were suggested for.

## Not explained

- [ ] smooth-off-again-win - the "off again" row of tests/smooth.ts failed once on Windows.
  Today: #242 split the check and prints what differs.
  Done when: the next failure's output names the cause.
- [ ] load-flakes - three timeouts in tests/ui-browser.ts and a photo_reveal row failed, seen once under heavy load.
  Done when: the cause is found, or a repeat under load is captured.

## Needs real material or a person

Each was built or measured on synthetic material only, or could not be tried by an agent.

- [ ] real-slow-motion - smooth slow motion with a person moving, shot at 120 / 240 fps.
- [ ] real-voice-separation - voice separation on 30-60 s of someone talking over music.
- [ ] real-pin - pin_to on real camera footage; its accuracy is measured on drawn footage only, and the speed of following 4K footage is not measured.
- [ ] real-rough-cut - the rough cut and its default pause lengths (1 s, shortened to 0.5 s) on real talking videos; measured so far on hand-written labelled lines and system voices.
  Done when: real recordings have been listened to after cutting, and the defaults are kept or changed for a stated reason.
- [ ] real-passages - passage picking on real people talking: where the edges fall, what the engine mishears, and whether the page is usable for choosing from a long talk; measured so far on written labelled lines and system voices.
- [ ] real-takes - take detection and cuts on real speech that has repeated takes.
- [ ] real-color-match - colour matching by areas on real footage.
- [ ] real-fcp - open the baked FCPXML in Final Cut Pro.
- [ ] real-pi-resume - resume a chat session with the real pi CLI.
- [ ] real-devices - screen readers and touch devices.

## Decided against

Not to be proposed again without a new reason.

- Real-time GPU rendering.
- 10-bit HDR output.
- Rotoscoping.
- Energy-based word refinement as a separate feature: cut_words already cuts in measured pauses. Look again only if real speech shows clipped words.
- Deleting the project cache automatically: a warning only (above 5 GB). Previews and proxies keep their own size caps.

## Investigations

- [ ] ui-fetch-keepalive - tests/ui.ts: fetch() on pooled connections (kind: scout) (noted 2026-12-05)
  Premise: a pooled keep-alive socket left idle past the UI server's 5 s keepAliveTimeout while a blocking call runs is reset (ECONNRESET, main ab7582c, Windows). PR #136 gave every node:http request() in tests/ui.ts its own connection; the 4 fetch() calls stay on Bun's pool because no blocking step runs between a fetch and a pooled connection it could take.
  Evidence: logs/ui-fetch-conn-7a04e32.log, logs/ui-fetch-hold-7a04e32.log; Bun's fetch hits the race in 2-3 of 6 runs after a 6 s hold, 0 of 6 with keepalive: false (logs/review-137-ka-fetch-probe.log, probes/ka-fetch-probe.ts).
  Done when: the next fetch() added after a blocking call passes keepalive: false, or Bun's fetch drops a socket the server closed.
- [ ] win-cache-hold - Windows holds a just-written cache file (kind: scout) (noted 2026-12-05)
  Premise: a freshly rebuilt matte-*.mov is refused rename for 0.6-1 s; #134 waits it out with whileHeld.
  Evidence: handle64 found no process handle, no child alive, Defender off (diag PR #133); eperm-cache-rename-2026-12-04.md.
  Done when: the holder is named, and whileHeld is either kept with that reason or removed.
- [ ] ci-runner-loss - GitHub runners lost or never acquired (kind: scout) (noted 2026-12-05)
  Premise: the Windows loss was jobs.ts tree() trusting a reused ParentProcessId (fixed in PR #139, b76ff81: 4-8 of 12 runners lost before, 0 of 12 after); macOS jobs "not acquired by Runner even after multiple attempts" (runs 47340861531, 47352382809) are unexplained.
  Evidence: win-runner-loss-686b2ba-2026-12-05.md. A rerun is justified only with that annotation as evidence, never to turn a red row green.
  Done when: the macOS cases are explained or stop recurring.
- [ ] helper-bogus-hang-win - the vision helper's bogus-job row hung once on Windows (kind: scout) (noted 2026-12-07)
  Premise: tests/jobs.ts "helper exits normally (code 1, KeyError) with its stop watcher armed" was killed by its 15 s guard once, with empty stderr (ci/diag-wh12-47527472899/r12.txt:5014, diag #138 round 12, not main).
  Evidence: not reproduced on main 73dcce4 (9600 of 9600 helper runs, ci/diag-hh1-47682457393; 269 of 269 rows in 55 min on 12 runners, ci/diag-hh2-47683210750). Since #147 (41eaae3) every helper run arms faulthandler, prints a start marker, and logs process, threads, children, CPU and memory when still alive at 12 s.
  Done when: the next failure's captured log names the cause.
