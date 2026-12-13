# Backlog

Open items only; closed ones live in Git history. Paths under logs/, ci/, probes/ and *.md evidence files are in the project bot's files dir, not in the repo.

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
