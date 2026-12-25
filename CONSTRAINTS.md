# Constraints

## Floor

- No new suppression comments (`@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `# noqa`, `# type: ignore`)
- No stubs, empty `catch`, `TODO`, or `FIXME` in place of an implementation
- No skipped, focused, or deleted tests, and no assertions removed from kept tests
- No secrets in source
- No raw `writeFileSync`/`cpSync` inside `src/` outside `src/safe-write.ts`
- No Bun-only APIs (`Bun.*`) inside `src/` (must run on Node >= 22)
- This file changes only in a commit of its own
- The full check before a review or a merge runs `bun run test` with every environment-gated row on, and its output has no line that reports a skipped row (`SKIPPED:` or `- ... skipped`; E1 is the only exception). The environment-gated rows are `AGENTCUT_FCPXML_DTD`, `AGENTCUT_OTIO_PY`, a whisper engine (`whisper-cli` with `AGENTCUT_WHISPER_MODEL`, or openai-whisper), `AGENTCUT_TEST_VISION=1` with `AGENTCUT_TEST_VISION_FACE` and `AGENTCUT_TEST_VISION_PERSON`, and the macOS voice Linh for `say` (`tests/smoke.ts` voiceover, `tests/realmedia.ts`). CI may run without them; there each unset one prints its skipped line (user decision, 2026-12-02). This does not cover `tests/realmedia.ts`: it has no skip, so without Linh it fails, in CI too

## Enforced with numbers

| Dimension | Rule | Checked by | Runs at | Reason |
| --- | --- | --- | --- | --- |
| Types | errors <= 0 | `bun run typecheck` | edit | strict TypeScript (`noImplicitAny: true`) across backend and UI |
| Static & architecture gate | errors <= 0 | `bun run check` | edit | enforces zero circular value imports, `safe-write.ts` invariant, Node portability, `AGENTS.md` sync, a page build that reaches no `node:` built-in, and secret scan |
| UI page from source | failed <= 0 | `bun --no-install tests/launchers.ts` | pre-push | `agentcut ui` run from source refuses a missing or stale page (`ui_not_built`) |
| Node build | errors <= 0 | `bun run build` | pre-push | verifies shipped `dist/` ESM bundles build cleanly |
| Test suites | failed <= 0 | `bun run test` | pre-push | every suite of this OS in scripts/test.ts SUITES (unit, render, audio, MCP, CLI launchers, test runner, security writes, realmedia) |
| External browser E2E | failed <= 0 | `bun --no-install tests/ui-browser.ts` | pre-push | real Chrome under macOS `sandbox-exec` verifies UI, CSP, colour playback, and OS network containment |

## Measured and held

| Metric | Bound | Measured by | Reason |
| --- | --- | --- | --- |
| `AGENTS.md` size | <= 16384 bytes | `bun run check` | stays under the 16 KiB agent-harness truncation limit (measured: 11,236 bytes) |
| Value import cycles in `src/` | <= 0 | `bun run check` | keeps the module DAG acyclic (`parse` -> `color`/`schema` -> `layout` -> `validate` -> `model`) |

## Exceptions

| ID | Rule | Path | Reason | Removal condition |
| --- | --- | --- | --- | --- |
| E1 | No skipped tests | `tests/jobs.ts`: the 2 rows sent "once the helper has been told to stop" (DL-02/DL-07 prepare on another project, DL-02 cancel_job) | They need the window between the helper's stop and the server's exit that SIGTERM then SIGKILL gives on POSIX. On Windows the first kill is TerminateProcess, so there is no such window. They run on POSIX; on Windows a `SKIPPED:` line names them (user decision, 2026-12-01) | Windows gets a stop with a shutdown window (e.g. `terminate()` there waits its grace time after closing stdin before it kills), or the rows get a Windows stop that holds one |
