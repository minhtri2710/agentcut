# Backlog

## In flight
- [x] vlab-map - MAP: adopt VidLab/OpenChatCut strengths (kind: scout) (done 2026-11-25)
  ## Destination
  agentcut gains what VidLab / OpenChatCut do better (research 2026-11-24, clones of 0xsline/OpenChatCut f96502a and mkh1148/vidlab 466c9f2): text-over-face review, render QA, speech-gated transcription, RNNoise, temporal person matte, voice/music separation, film looks, and a full editor UI with an agent chat panel. Ideas only: both repos are AGPL-3.0, agentcut is MIT, no code is copied.

  ## Notes
  - Branch research/vidlab-openchatcut, one commit per ticket, no push. Checks: bun run typecheck, bun run test (per-user TMPDIR).
  - Contract changes (new op args, new fields) go in model.ts / ops.ts / docs.ts + regenerate AGENTS.md.
  - Model downloads keep the consent rule (allow_download, pinned sha256 + size).
  - Loop decode fix (PR #33, a file with sound reads each pass as its own stream) measured 2026-11-25 on a 20 s loop of a 2 s 1080p mp4 with AAC: draft render 3.4-3.6 s new vs 3.2-3.9 s old, final 5.9-6.6 s new vs 6.6-8.9 s old: no measurable cost.

  ## Decisions so far
  - UI stack: React 19 + Astryx (migrated from Preact in PR #35).
  - UI scope: base + media/library + inspector/export + transcript/review/history + dashboard, EN/VI switch (vlab-uiscope).
  - Chat panel: local agent CLI over agentcut MCP, no API keys (vlab-chat).

  ## Out of scope
  - Copying AGPL code from either repo (licence: agentcut is MIT).
  - Cloud generation (image/video/music), social publishing, stock search: OpenChatCut features unrelated to the agent-first editor.
  - Desktop packaging (Electron-like app) of the UI: human chose 2026-11-25 to keep `agentcut ui` in a local browser.
  All tickets shipped in PR #32 (merged 68b8ae3).

## Queued
- [ ] ui-fetch-keepalive - tests/ui.ts: fetch() on pooled connections (kind: scout) (noted 2026-12-05)
  PR #136 gave every node:http request() in tests/ui.ts its own connection (agent: false). Cause: a pooled keep-alive socket sat idle past the UI server's 5 s keepAliveTimeout while a blocking spawnSync ran, then ECONNRESET (main ab7582c, Windows).
  Paths in these items (logs/, ci/, probes/, *.md) are in the project bot's files dir, not in the repo.
  The 4 fetch() calls are left on Bun's pool. Line numbers are on #136's head:
  - :299 GET /api/events is the file's first fetch, so it opens a new connection.
  - :953 POST /api/upload opens a new connection: the SSE stream holds the earlier one.
  - :961 GET /files/renders/big.bin reuses :953's connection. Only a check() and an env restore run between them.
  - :1395 POST /api/render goes to a server started just before it, so it opens a new connection.
  No blocking step runs between a fetch and a pooled connection it could take. Evidence: logs/ui-fetch-conn-7a04e32.log (new connection per fetch) and logs/ui-fetch-hold-7a04e32.log (all ui checks pass with the process held 6 s before every fetch).
  Bun's fetch does hit the race: a POST after a 6 s hold on a reused socket failed in 2 of 6 runs (3 of 6 in the Reviewer's rerun, logs/review-137-ka-fetch-probe.log), and 0 of 6 with keepalive: false (probe probes/ka-fetch-probe.ts).
  Rule for the next fetch() added after a blocking call: pass keepalive: false.
- [x] vt-hang - a hung VideoToolbox hangs renders with no bound (kind: ship) (done 2026-12-07)
  When a VideoToolbox call hangs (hwaccel decode of a source 2560x1440 or larger, or a *_videotoolbox encoder), the render, codecs and frames hung with no error and no time limit. Seen on macOS CI (PR #135, run 47352382809 attempt 2).
  Fixed by PR #145: VideoToolbox is tried once per process for each use with a 5 s bound, then software with a warning. Red-first with a stand-in ffmpeg that hangs on every videotoolbox call: logs/vt-hang-{codecs,frames,jobs}-73dcce4.log.
  Under that seam three libvpx rows of tests/codecs.ts still fail: they start ffmpeg with an env that drops REAL_FFMPEG, so the seam has no real ffmpeg to hand the call to (probes/vt-hang-libvpx-cause.txt). Not a product fault.
- [x] r1b-sigterm-leftover-macos - the MCP server's stop can end with the part file and render temp left (kind: ship) (done 2026-12-08)
  Seen red on macOS CI on main 86f504f (#153's run 47977971621, job 147180010553; logs/r1b-macos-5d6a00c-147180010553.log: exit 143, out.part-21801-… and render-21801-… left), and before #135 (ci/log-main15-macos, ci/lander-main-d283fc9-a1/a2).
  Cause, shown with seams in PR #154: the stop is bounded (SHUTDOWN_MS, 1.9 s) and process.exit came before the render's own cleanup when the encoder outlasted its grace or the event loop was held (probes/r1b-shutdown/; red on main 3351f9a: run 47995909002, macOS and Ubuntu rows (a) and (b), Windows row (c); logs/r1b-rows2-red-3351f9a.log). CI timestamps of the original failure are not kept, so which of these ate its budget there is inferred, not shown.
  Fixed by #154: right before the exit the server removes the temps of renders whose own cleanup has not removed them (their children are already SIGKILLed by stopOnAbort's 1.5 s grace, or at the exit by the reaper or the job object) (whileHeld on Windows within the budget; one still held is named in a notice and the next render's sweep removes it).
- [x] r1b-inflight-frame - shutdown during a slow frame leaves the part file (kind: ship) (done 2026-12-05)
  The MCP server's stop waits SHUTDOWN_MS (1.9 s), but encodeFrames waited for the frame being drawn. Fixed by PR #135 (merged as 686b2ba), red-first with a seam: logs/r1b-red-89259ae.log.
- [ ] win-cache-hold - Windows holds a just-written cache file (kind: scout) (noted 2026-12-05)
  A freshly rebuilt matte-*.mov is refused rename for 0.6-1 s. handle64 found no process handle, no child process was alive, and Defender was off (diag PR #133).
  #134 waits it out with whileHeld. The holder is still unnamed (Reviewer Info on #134). Evidence: eperm-cache-rename-2026-12-04.md in the project bot's files.
- [ ] ci-runner-loss - GitHub runners lost or never acquired (kind: scout) (noted 2026-12-05)
  Windows jobs "lost communication" after about 61 min (run 47299636142, job 144927651730). macOS jobs "not acquired by Runner even after multiple attempts" (runs 47340861531 and 47352382809).
  A rerun is justified only with that annotation as evidence, never to turn a red row green.
  Windows cause found and fixed (2026-12-06): tests/jobs.ts tree() trusted ParentProcessId, and Windows reuses pids, so cleanup loops SIGKILLed csrss, winlogon and dwm and the VM died. PR #139 (merged as b76ff81) skips processes older than their named parent, shared with the test runner's deadline in scripts/proc-table.ts. Diag #138: 4-8 of 12 runners lost before, 0 of 12 after (rounds 12-13). Evidence: win-runner-loss-686b2ba-2026-12-05.md. The macOS "not acquired" cases are not explained.
- [x] pin-mcp-stop-after-commit - no row stops the MCP server after a render committed its output (kind: ship) (done 2026-12-07)
  Covered elsewhere: a stop after the commit through the CLI (tests/jobs.ts "SIGTERM to a CLI render after its output was written", and the Windows kill row) and through MCP cancel_job ("cancel_job while the loudness pass runs"). Not covered: the MCP server's own shutdown (stdin EOF, SIGTERM, SIGKILL) once out.mp4 is in place: the job state it reports and whether out.mp4 stays whole. The R2/R6/R7 render rows cannot cover it, as they assert no output (PR #140 holds their encoder until the stop). Reviewer Info on #140.
  A row next to the cancel_job loudness row: the stub-bin stand-in holds the loudness pass, then the server is stopped instead of cancelled. Red-first.
- [x] ci-choco-ffmpeg - Windows CI installs ffmpeg from the Chocolatey feed (kind: ship) (done 2026-12-07)
  .github/workflows/ci.yml runs "choco install ffmpeg -y". The feed answered 503 Service Unavailable for ffmpeg 9.1.0 in 2 of 12 diag jobs (diag #138 round 8, run 47507412825, jobs 145634747783 and 145634747883; log logs/choco-503-145634747783.log), which fails the job before any test runs.
  Install a pinned ffmpeg release download with its sha256 checked, cached between runs, instead of the feed. Own PR.
- [ ] helper-bogus-hang-win - the vision helper's bogus-job row hung once on Windows, cause unknown (kind: scout) (noted 2026-12-07)
  tests/jobs.ts "helper exits normally (code 1, KeyError) with its stop watcher armed" was killed by its 15 s guard once: {"code":null,"signal":"SIGKILL","ms":15055,"stderr":""} (ci/diag-wh12-47527472899/r12.txt:5014). That run is diag #138 round 12 (workflow head d96129f, which checked out cabb07e, an earlier head of #139), not main. src/vision-py.ts is byte-identical at cabb07e and 73dcce4 (sha256 a0ed57cca568a712...).
  Not reproduced on code merged into main 73dcce4, both from Git Bash on Windows: the helper alone, 9600 of 9600 runs normal (diag PR #144 head 240163f, run 47682457393, ci/diag-hh1-47682457393); the whole tests/jobs.ts suite looped 55 min on 12 runners, the row 269 of 269 normal, slowest 4527 ms (head 241ba3f, run 47683210750, ci/diag-hh2-47683210750).
  Empty stderr: python printed nothing, not even its traceback, so the failing log names no cause. Evidence capture in main since #147 (41eaae3): every helper run arms faulthandler and prints a start marker, and one still alive at 12 s has its process, threads, children, CPU and memory logged; the bogus-job row runs through it. Stays scout until the next failure.
- [x] srt-acl-backup-privilege - tests/export.ts "an unreadable srt" is red on Windows when the suites run from Git Bash (kind: ship) (done 2026-12-08)
  Fixed by #153: the Windows fixture is a byte-range lock held by another process, checked by the read itself. From a Git Bash step with both privileges Enabled, the deny ACL was red (run 47977971621) and so was a handle held with no sharing (run 47978178617); the lock is green from Git Bash and PowerShell (run 47978444704).
  Red in every job of diag #138 rounds 1-5 that kept a log (ci/diag-wh-47480615036/*-export.txt: 3 of 3 runs red per commit; rounds 2-5: 6, 11, 12 and 12 job logs), which ran the suites from shell: bash; green in main and PR Windows CI, which runs the suites from PowerShell.
  Shown, in diag PR #142 (runs 47668521893 and 47668717038; logs/diag-srt-acl-47668521893.log, logs/diag-srt-acl-47668717038.log): from the Git Bash step, C:\Windows\System32\whoami.exe /priv lists SeBackupPrivilege and SeRestorePrivilege Enabled (also in a powershell started by that bash); from the PowerShell step both are Disabled. The file's ACL is the same in both (Everyone:(DENY)(R)). From Git Bash, bun and node read the denied file; from PowerShell both get EPERM.
  Mechanism, from the sources (not run here): at bun-v1.4.5 (a773343, CI's Bun), readFileSync opens through sys::open (src/runtime/node/node_fs.rs:7123), which on Windows is sys_uv::open (src/sys/lib.rs:3645), i.e. libuv's uv_fs_open (src/sys/sys_uv.rs:98); Bun builds oven-sh/libuv 8023581 (scripts/build/deps/libuv.ts:28, no patch touches fs__open), whose fs__open always sets FILE_FLAG_BACKUP_SEMANTICS (src/win/fs.c:588). node opens through libuv's fs__open too. CreateFileW's documentation says that flag makes the system override file security checks when the process holds those privileges, so the deny does not apply from Git Bash. Bun main (b4928cb) opens with NtCreateFile and FILE_OPEN_FOR_BACKUP_INTENT instead (src/sys/windows/fs.rs:140), the same backup semantics. Copies: probes/bun-1.4.5-open-path/.
  Not an AgentCut bug: parseSrt only reads, and the row's Windows fixture was the deny ACL (tests/export.ts:333 before #153), which an enabled backup privilege overrides. So the row was red when the suites run from Git Bash as an administrator, on CI or on a developer's machine.
  The fix this called for: a Windows fixture whose read fails without relying on the access check, which backup semantics skip (done in #153; its first try, d98385e, a handle held with no sharing, did not work: run 47978178617).
- [x] pin-release-forget - no row pins forget(file) at the start of release() (kind: ship) (done 2026-12-07)
  Reviewer Low on #122: moving forget(file) leaves every row green (mut-122-no-forget-first.log).
  Removed instead of pinned: withLock reaches release() only after dropLeftover has dropped this process's record of the lock (a delete refused as in use leaves the file, so the lock is not taken), so the call found no record to drop. Only a third party deleting a live process's lock in that gap could leave one.
- [x] pin-real-download-off - no row pins realDownload = false (kind: ship) (done 2026-12-08)
  Reviewer Low on #95: setting it to true leaves every row green (mut-95-download-on.log).
  Pinned by #151: a real row asks for silueta, outside TEST_MODELS, with a fetch that counts and fails; with AGENTCUT_TEST_VISION_MODELS it must be model_not_cached with no fetch (red with realDownload = true: 3 fetches).
- [x] ui-templates - UI: templates in the Library (kind: ship) (done 2026-11-25)
  Slice. The Library gains a Templates section: pick a template, fill its args (media from the media pool, text fields), apply = one apply_template batch with the revision rule.
  Acceptance: every template in capabilities.templates is listed with its args; applying adds its clips in one undoable step; a missing required arg shows the validation message; ui + ui-browser checks.
  Built: template args typed in presets.ts (kind, doc, required), one generic required check in apply_template (replaces the media-only and per-template checks), capabilities.templates and the page share that table; Library > Templates opens a form per template (media from the pool, music/background pickers, item rows). Found on the way: snap_to_beats and add_captions transcribe resolved a relative path against the working directory only (add_clip also tried the project folder); all three now use the same rule. edit-ops, ui-browser and the full suite pass.
- [x] chat-clis - UI chat: more local agent CLIs (kind: ship) (done 2026-11-27)
  Slice. The chat panel can drive the agent CLIs installed here besides claude: pi, omp. Each run keeps today's guarantees: the agentcut MCP server for the open project is the only tool set (no shell, no file edits), nothing in the user's own CLI config is changed, no model keys in agentcut, stop kills the run, replies and tool calls stream.
  Acceptance: per CLI, a real run on this machine makes an MCP call and streams its reply, or the CLI is left out with the reason it cannot meet the guarantees; the panel lets the human pick among the available ones.
  Built: src/chat.ts launches claude (stream-json), pi and omp (--mode json, MCP config written under .agentcut/chat/<cli> via safe-write, their own tools off), and devin (ACP over stdio: session/new carries the locked agentcut MCP server, smart mode, permission requests granted only for agentcut tools via `_meta["cognition.ai/permissionRule"]`); the panel shows a CLI picker when more than one is installed. Real runs here (project_info call, then a resumed second turn): claude 9.6 s / 3.7 s, pi 19.0 s / 5.9 s, omp 7.1 s / 5.4 s, devin 21.6 s / 8.3 s.
  Left out by the owner's decision: agy (sign-in expired and read_file needs no permission). Known gap, accepted: pi starts the user's global MCP servers too, but only codemode and mcp__agentcut* tools are callable.
- [x] vlab-rvm - remove_background: RVM temporal matte (kind: ship) (done 2026-11-25)
  Slice. remove_background gains a temporally stable video matte model: Robust Video Matting mobilenetv3 (15 MB ONNX, weights GPL-3.0, downloaded on consent, never bundled), recurrent state carried across frames, through the runtime chosen in "Inference runtime".
  Acceptance: flicker metric (mean abs alpha change between frames on a static subject) lower than u2net_human_seg on a fixture; cached and deterministic; capabilities.matte_models lists it with licence.
  653e930: built (model rvm_mobilenetv3, recurrent states carried across frames, capabilities lists the GPL-3.0 licence); cached and byte-identical on recompute (real row). Not verified: the flicker comparison, since no footage of a person is available here. Run AGENTCUT_TEST_VISION=1 AGENTCUT_TEST_VISION_PERSON=<clip of a person standing still> bun tests/vision.ts to measure it (downloads u2net_human_seg, 176 MB).
  Flicker measured 2026-11-25 on an 8 s CC0 clip (Wikimedia Commons "Entrevista Maricarmen Canales - TECMTY.webm" from 60 s, cropped 300x360 to the seated speaker, not committed): mean abs alpha change per frame RVM 0.00215 vs u2net_human_seg 0.00229 (240 frames, ~6 % lower); the real row passes. Both mattes checked by eye at 4 s: full person masks, RVM keeps more hair detail. The margin is small on a talking subject.
  Static subject 2026-11-25: public-domain NASA photo "Jessica Meir full length portrait (1).jpg" as an 8 s 30 fps clip (360x480) with temporal noise (noise=alls=8:allf=t), not committed: RVM 0.000352 vs u2net_human_seg 0.000432 (240 frames, ~19 % lower); mean alpha 0.169 vs 0.173 (both cover the person).
- [x] vlab-separate - audio: voice/music separation (kind: ship) (done 2026-11-25)
  Slice. A new op/analysis separates a clip's audio into voice and music stems (Spleeter 2stems ONNX, MIT weights, 2 x 39 MB, consent download), cached, usable as audio clips (e.g. duck or drop the music under captions).
  Acceptance: stems sum back to the source within a tolerance; op documented; prepare-style pending flow like vision ops.
  b46f523: field stem + op separate_audio, prepare computes both stems once per file (models pinned to the sherpa-onnx HF commit 7001ba3, sha256 checked). Music = source - voice, so the sum is exact by construction: helper max error 2.4e-7; mixed back through the renderer the residual is under -50 dB (real row). Separation on a TTS voice + synthetic bed: voice-only input keeps 99.98 % in the voice stem, music-only input leaves the voice stem at -63 dB; ~0.1 s per 1 s of audio on this Mac. vision suite (fake + AGENTCUT_TEST_VISION=1 real rows) passes except the KCF row, which fails identically on clean HEAD.
- [x] ui-chat - UI: agent chat panel (local CLI) blocked-by: ui-shell (kind: ship) (done 2026-11-25)
  Slice. Chat panel drives a locally installed agent CLI (claude or codex, found on PATH) in non-interactive mode with agentcut's MCP server configured for the open project, streams its messages and tool calls, can stop it. The page re-reads the project after each write.
  Acceptance: a message produces a streamed reply and tool calls; stop kills the child; with no CLI found the panel says how to install one; the server keeps loopback-only and the page token rule.
  Leaves out: API-key LLM providers (rejected by the human).
  cff8d70: claude -p stream-json, agentcut MCP only, events over SSE, stop/new chat; "page token rule" read as the existing host/origin/JSON guard (no token exists in the code). Codex not supported: not installed here, so unverified. ui + ui-browser pass; one real claude run checked by hand.
- [x] ui-dashboard - UI: project dashboard blocked-by: ui-shell (kind: ship) (done 2026-11-25)
  Slice. agentcut ui on a folder that is not a project lists the projects under it with thumbnails and dates; create, open, duplicate.
  Acceptance: opening switches the page to the editor of that project; creating runs create_project.
  2a9c384: dashboard on a folder with no project; create/duplicate/open (open = that project's editor server); ui + ui-browser pass.
- [x] ui-transcript - UI: transcript panel with text-based cuts blocked-by: ui-shell (kind: ship) (done 2026-11-25)
  Slice. Transcript tab shows the words of a clip's media (transcribe, cached), click seeks; selecting words and deleting them cuts that stretch (split + remove on the clip), one batch.
  Acceptance: deleting words removes exactly their media span from the timeline; undo restores it.
  2d7048a: Transcript tab (words cached in previews/ui/transcripts), click seeks, shift-click + Cut = one remove_range (new op, shares keepSegments with remove_silence); edit-ops, ui, ui-browser pass.
- [x] ui-library - UI: library with previews blocked-by: ui-shell blocked-by: ui-media (kind: ship) (done 2026-11-25)
  Slice. Left-panel Library tab: transitions, effects, looks, text presets, caption presets, templates, each with a preview agentcut renders (cached) from a reference frame; drag onto a clip or the timeline applies it.
  Acceptance: previews are deterministic and cached; applying is one op batch; ui-browser checks.
  5316b1a: looks, effects, transitions, text and caption presets with stills cached in previews/ui/library per version; click or drag = one op; text style on a free lane = new title; ui + ui-browser pass. Templates left out: they need the user's media.
- [x] ui-inspector - UI: form inspector blocked-by: ui-shell (kind: ship) (done 2026-11-25)
  Slice. Inspector form generated from the model field tables per clip type (with ranges and enums), colour grade and audio fx controls, the JSON tab kept.
  Acceptance: a form edit is the same op the JSON edit would be; invalid values show the validation message; ui-browser checks.
  2be163b: form + JSON tabs; out-of-range shows validation message; ui + ui-browser pass.
- [x] ui-review - UI: review and history panels blocked-by: ui-shell (kind: ship) (done 2026-11-25)
  Slice. Review panel runs review and lists findings (text_over_face included) with seek and select; history panel lists undo entries with authors, undo/redo to a point.
  Acceptance: clicking a finding seeks and selects its clip; ui-browser checks.
  2e80f77: review + history tabs, steps on undo/redo. ui + ui-browser pass.
- [x] ui-export - UI: export dialog with QA blocked-by: ui-shell blocked-by: vlab-renderqa (kind: ship) (done 2026-11-25)
  Slice. Export dialog: format/codec/quality/range/subtitles, progress, and the result's qa, loudness and contact sheet.
  Acceptance: renders through the existing job API; qa issues listed with seek links.
  e0118b8: export dialog + qa list with seek. ui + ui-browser pass.
- [x] ui-timeline - UI: timeline thumbnails, waveforms, track headers blocked-by: ui-shell (kind: ship) (done 2026-11-24)
  Slice. Video/image clips show a thumbnail strip, audio clips a waveform (server endpoints computing cached thumbnails and peaks), each track a header with hide/mute/lock (track fields in model.ts if missing), badges for transitions/effects, markers on the ruler.
  Acceptance: header toggles write ops with the revision rule; thumbnails and peaks are cached and capped like previews; ui-browser checks cover toggles.
  4b1fc76: strips, waveforms (/api/peaks), fx badge, hide/mute toggles; lock split out to track-lock (needs ops-level refusal). ui + ui-browser pass.
- [x] ui-media - UI: media pool blocked-by: ui-shell (kind: ship) (done 2026-11-24)
  Slice. Left-panel Media tab: project assets with thumbnail, duration, kind; search; import by path or file drop into media/; drag onto the timeline adds a clip (add_clip with at/track).
  Acceptance: import and drag land as ops with the revision rule; ui-browser checks for drop and drag.
  d54e573: media tab, /api/upload into media/, drop to lane. ui, ui-browser (5 new rows), jobs (sweep rows), writes, launchers pass.
- [x] ui-shell - UI: Preact shell, dark theme, 4-zone layout, EN/VI switch (kind: ship) (done 2026-11-24)
  Slice. Port the page to Preact with today's features intact (viewer, timeline drag/trim, inspector JSON, keyframes, compounds, prepare consent, render, undo/redo), in a dark 4-zone layout (left panel tabs, preview, inspector, timeline) with an English/Vietnamese string table and a switch (stored per browser).
  Acceptance: every ui and ui-browser check passes unchanged in meaning; bun run ui --check passes; no string literal in components outside the table.
  Leaves out: new panels (their own slices).
  c0db8d9: Preact page, all ui + ui-browser checks pass (one row now checks focus by clip id, not node replacement), EN/VI switch with 3 browser rows, ui --check passes, page.gen.ts identical under Bun 1.4.4 and 1.4.5. Layout stays header/viewer/side/timeline: the left panel arrives with ui-media (an empty column would be decoration). preact is a devDependency (bundled into the page).
- [x] vlab-looks - color: film-emulation looks (kind: ship) (done 2026-11-24)
  Slice. Film-emulation looks (kodak_gold, portra, velvia, cinestill, bleach_bypass, ...) as formulas in the colour grade, next to the existing look names, deterministic and render-tested.
  Acceptance: each new look renders and changes scopes stats in its expected direction; names listed in capabilities and GUIDE; no .cube files shipped.
  fa2b874: six film-stock looks as grade presets (no LUT files); tests check each one's direction on a desaturated pattern.
- [x] vlab-renderqa - render: QA of the written file (kind: ship) (done 2026-11-24)
  Slice. Every video render result carries a QA of the written file: probe the output and compare duration, size, fps, audio stream presence with the timeline; scan for frozen stretches (freezedetect) and black (blackdetect) in the output; findings in result.qa with times.
  Acceptance: a normal render reports qa ok; a forced mismatch (e.g. timeline with audio rendered by a path that drops it, or a still-frame stretch) is reported with times; draft renders included; cost bounded (one extra ffmpeg pass, measured).
  Leaves out: frame-sample evidence images; automatic retries.
  d5897c9: result.qa on every video render (probe compare + freezedetect frozen_picture with clip ids). blackdetect left out: review already reports black frames with text_ids on the timeline, a second detector on the output would repeat it. Cost ~10% of render (20 s 1080x1920: 0.26 s / 2.1 s draft, 0.5 s / 4.7 s final).
- [x] vlab-face - review: text covering a face (kind: ship) (done 2026-11-24)
  Slice. review reports text and captions that cover a face: for each text/captions clip window, intersect its drawn box with the face boxes of the picture below (analyze_subject results already cached in the project; a clip with no cached analysis is not analysed by review and is listed as unchecked).
  Acceptance: a title over a cached face is a finding with time range, text id and clip id; a title beside the face is not; no vision compute runs inside review; GUIDE/AGENTS.md updated.
  Leaves out: auto-moving the text (a later op), saliency-only subjects.
  review reports text_over_face from cached subject analyses (overlap >= 25% of the smaller box); clips without one are listed in checked.faces.unchecked; tests/vision.ts covers hit, miss, unchecked
- [x] vlab-chat - Chat panel backend (human decision) blocked-by: vlab-uiscope (kind: scout) (done 2026-11-24)
  Grilling (human). Question: what powers the UI's agent chat panel?
  Options seen in OpenChatCut: direct LLM APIs with user keys (AI SDK, many providers) | drive a local agent CLI (Claude Code / Codex / Copilot) as a subprocess against agentcut's own MCP server. Also: which tools the chat agent may call, approval of its edits (OpenChatCut: draft session + human approval), and where keys live.
  Human chose 2026-11-24: drive a locally installed agent CLI (Claude Code / Codex) connected to agentcut's MCP server; no LLM keys or SDK in agentcut; edits keep the revision rule.
