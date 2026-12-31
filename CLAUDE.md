# AgentCut repo (TypeScript)

Agent-first video editor. Read [AGENTS.md](AGENTS.md) to *use* it; this file is for *developing* it.
Read [CONSTRAINTS.md](CONSTRAINTS.md) before writing code; change it only in a commit of its own.

- Setup: `bun install`, and Node >= 22 on PATH (the launchers suite runs the `dist/` bundles with `node`; CI installs Node 22). Run from source: `scripts/ac …` (CLI), the `.mcp.json` command (MCP; copy its flags to launch it by hand): they pass `--no-install --no-env-file --config=scripts/bunfig.empty.toml`, so a bunfig.toml and .env in the working dir are not read and nothing is auto-installed (tests/launchers.ts). The editor page, src/ui/page.gen.ts, is generated and not in git: `bun install` builds it (the `prepare` script, on every install); after pulling or editing the page sources run `bun run ui` (`agentcut ui` from source refuses a missing or stale page, code `ui_not_built`).
- Check: `bun run check` (builds the page, then runs `typecheck`, `AGENTS.md` sync + size cap, zero circular imports, `safe-write.ts` & Node-portability checks), then `bun run test` (builds the page, then one suite at a time: they share FFmpeg, Chrome and the CPU, and the timing rows fail under load; the suites and the OSes each runs on are `SUITES` in scripts/test.ts, which runs this OS's by default; they need a per-user TMPDIR, since the vision helper refuses a cache under a shared temp dir); ui-browser needs macOS and /usr/bin/sandbox-exec and fails without them when given by path. A suite still running after 1200 s fails by name and its process tree is killed, with no retry (`--timeout S` sets another deadline). The deadline is the slowest measured suite times 2: vision with the real-vision rows took 572 s locally, and jobs took 287 s on GitHub's macOS runner. It makes a hang fail closed instead of holding CI until its 6 h job limit. Raise it only when a suite's measured time grows. Export roundtrip
  checks run when `AGENTCUT_OTIO_PY` (python with opentimelineio and otio-fcpx-xml-adapter, e.g. a uv venv) / `AGENTCUT_FCPXML_DTD` (FCPXMLv1_10.dtd,
  shipped inside Final Cut Pro) are set; the realmedia transcription round-trip when a whisper engine is found (whisper-cli, whisper-cpp or main with `AGENTCUT_WHISPER_MODEL`:
  ggml-base.bin is what its 80% threshold was measured on; or the `whisper` command of openai-whisper, with its own default model); the real vision rows with `AGENTCUT_TEST_VISION=1` (downloads packages and models), plus `AGENTCUT_TEST_VISION_FACE=<image
  or video with one face>` and `AGENTCUT_TEST_VISION_PERSON=<short clip of a person standing still>`. Set them for the test run only; each one unset prints a skipped line. realmedia needs macOS `say` with the Vietnamese voice Linh and fails without it (System Settings > Accessibility > Spoken Content, or Read & Speak > System Voice > Manage Voices).
  A full check also sets `AGENTCUT_TEST_VISION_MODELS=<root>/models`, so the real vision rows download no model: fill that dir once, and again after a model pin
  changes, with `bun scripts/test-models.ts <root>` (it fetches each model missing there or differing from its sha256 pin); the suite fails those rows, without
  running them, when a model there is missing or differs, and runs them with downloads off, a Python download by uv included: the host then needs a Python 3.12 or 3.13
  (`uv python install 3.12`). Unset, it prints no skipped line: the real rows then download the models they need.
- Build: `bun run build` -> `dist/` (Node >= 22 bundles); `bun run build -- --compile` -> `bin/agentcut` (single binary; on Windows `bin/agentcut.exe` with `bin/icudtl.dat` beside it, the ICU data Skia's text layout reads, which the binary cannot carry: ship both). `bun run ui` writes src/ui/page.gen.ts (the page and its assets as strings the server serves) with the installed Bun; `bun run build` writes it first, so dist/ and the binary carry the page of the current sources.
- Perf tools: `bun scripts/profile-frames.ts <project>`, `bun scripts/profile-layers.ts <project>` (both build their renderer in scripts/profile-renderer.ts);
  `bun scripts/profile-ui.ts [--only small,medium,large,audio60,fx4k] [--out DIR]` measures the editor page in contained Chrome over projects it generates (selection, seek, scrub, zoom, scroll, play, memory, two tabs); lab numbers of one machine, not a gate: run it alone, as the suites.
- Deciding what to improve: start from `agentcut feedback summary --md` (ranked backlog from agent notes + auto-logged
  errors, guessed names, rejected batches, latency, render speed). Guessed names usually mean "rename" or a clearer hint and docs (no aliases: one name per op and field);
  mark notes done with `agentcut feedback resolve <id>`. Tests use an isolated AGENTCUT_HOME - keep it that way.
- `api.ts` is shared by `cli.ts` and `mcp.ts`: add features there once.
- New op: `op(...)` in `ops.ts` (doc + args are surfaced to agents automatically); add clip fields to the field tables in
  `schema.ts` (validation + schema come from them; `model.ts` only re-exports parse/schema/layout/validate); mention it in `docs.ts` GUIDE and regenerate AGENTS.md (`bun run docs`). Pro ops live in `ops-edit.ts` / `ops-compound.ts`;
  ops that copy/split clips must keep detached audio (`linkedAudio`) and nested compound ids (`renameNested`) consistent.
- Contracts: CLI prints exactly one JSON object; errors are `EditError(message, code, hint)`; batches stay atomic and
  never save a timeline with new validation errors; renders are deterministic (effects are seeded by time).
- Performance rules: never import `@napi-rs/canvas` from the edit path (only render/text/effects; use `canvas.ts`);
  avoid Skia `imageSmoothingQuality` medium/high and `overlay`/`soft-light` full-frame blends (3-10x slower);
  cache static layers; reuse canvases (`scratch()`); keep FFmpeg doing decode/scale/filters.
- Cross-platform: node: APIs only (no Bun-only APIs in src/), pathlib-style joins, no shell strings.
- Decisions (durable; change only with the user):
  - UI stack: React 19 + Astryx; `agentcut ui` stays a local browser page, no desktop packaging.
  - UI chat runs a local agent CLI over the agentcut MCP server: no API keys.
  - No AGPL code is copied (agentcut is MIT); ideas from VidLab / OpenChatCut only.
  - Out of scope: cloud generation (image/video/music), social publishing, stock search.
  - Open items (planned features, known limits, investigations): [backlog.md](backlog.md).
- Commits: Conventional Commits. Subject `type(scope): summary`: at most 72 characters, imperative, no trailing period. Types: feat, fix, refactor,
  perf, test, docs, build, ci, chore. Scope names the area touched, e.g. cli, ui, api, ops, audio, vision, tests, docs. Then a blank line and a body
  that says why; the body is required for feat, fix, refactor and perf. What changed in detail goes in the body, never in the subject. Never
  rewrite pushed history.
- Pull requests: the title takes the same form as a commit subject, short enough that `<PR title> (#N)` stays within 72 characters (65 up to
  PR #999, 64 from #1000). Merge with `gh pr merge N --squash --subject "<PR title> (#N)" --body "<why>"`, the body saying why as a commit's
  does: the squash commit on main follows the convention too, and the local commit-msg hook never sees a commit GitHub creates.
