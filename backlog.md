# Backlog

Open items only; closed ones live in Git history. "Decided against" is the one exception: it stays so that those ideas are not proposed again. Paths under logs/, ci/, probes/ and *.md evidence files are in the project bot's files dir, not in the repo.

Features are in the order to take them; the owner may change it. The old PRs named here (#163, #164, #165, #168) are source material, not for merging as they are: they stay open until their replacement is merged, and the owner is asked before each is closed.

## Features

- [ ] rough-cut - one reviewable list of cuts (from old PR #163; Sous Chef has it)
  For: cleaning up a talking video in one pass instead of three.
  Today: remove_fillers, remove_silence and clip_words / cut_words exist apart from each other, each its own undo step. The web transcript panel removes fillers and cuts words or takes; remove_silence has no web control.
  Missing: one list made of filler words, long silences and repeated takes, each with its time and reason.
  Done when: each cut in the list can be accepted or rejected, and the accepted ones apply as one undo step.
- [ ] passage-picks - choose passages by what is said (from old PR #163; AutoClip has it)
  For: building an edit from the best parts of a long talk.
  Today: index_moments words=true, suggest_shorts and make_shorts cover part of it: picks are {start, end, title?} in source seconds, each becomes its own new project, and the web editor has a shorts dialog. clip_words reads the words of a clip already on a timeline.
  Missing: naming a passage by a stable reference into the transcript rather than by seconds, keeping a reason with each pick, and putting chosen passages together on one timeline.
  Done when: an agent or a person can choose passages by reference, each with a title and reason, review them, and put them on a timeline in one undo step.
- [ ] logo-pin - a logo or picture on a slanted plane in footage
  For: replacing or adding a sign, screen or box face that stays in place as the camera moves.
  Today: an overlay can be placed, scaled and rotated with keyframes, and track_to makes it follow an object's position. Nothing draws it in perspective.
  Missing: four-corner placement, tracking of the plane, and drawing it the same in preview, render and export.
  Done when: a picture pinned to a plane in moving footage stays on it, checked on frames.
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

- [ ] zoom-suggestions - suggest_zooms is measured only on synthetic screen recordings (scripts/zoom-recordings.ts). It misses a menu that opens over a playing video, and on footage that is not a screen recording its suggestions are not to be trusted.
  Done when: measured on real screen recordings, and the misses and false zooms that matter are found.
- [ ] match-short-window - in a window about 600 px high, Apply in the "Pick areas to compare" dialog is cut off and cannot be scrolled to (the dialog hides what is past its height; other dialogs not checked).
  Done when: every dialog's buttons stay in view in a short window.
- [ ] zoom-preview - the web dialog previews a zoom as one still of its middle, not the movement.
  Done when: the move can be watched before it is applied.
- [ ] review-messages-vi - the messages of the review panel's findings are English in the Vietnamese UI.
  Done when: each finding reads in the page's language.
- [ ] jl-at-removal - a J- or L-cut at a removed stretch keeps hard sound edges (no 5 ms fades), and restore_range then refuses with audio_misaligned.
  Done when: such a join does not click, and the stretch can be restored or the refusal is no longer needed.
- [ ] color-match-areas - the web picker ("Pick areas to compare") measures one moment per clip, where match_color by default measures five, and it refuses a box under about 1.8% of the picture; an open picker does not notice a media file replaced in place; a match that changes nothing still adds a history entry.
  Done when: a small or noisy box is measured reliably, a replaced file is noticed, and a no-change match leaves history alone.
- [ ] takes-recall - take detection misses a restart that goes on differently, most two-word stutters and an abandoned second attempt; Whisper often writes a sentence said twice only once, which leaves nothing to find.
  Done when: measured on real speech, and the misses that matter are found.
- [ ] loop-check-misses - the loop check does not tell one skipped frame from motion, or see a small object that jumps on a still picture.
  Done when: both are reported without new false findings.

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
