# Constraints

## Floor

- No new suppression comments (`@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `# noqa`, `# type: ignore`)
- No stubs, empty `catch`, `TODO`, or `FIXME` in place of an implementation
- No skipped, focused, or deleted tests, and no assertions removed from kept tests
- No secrets in source
- No raw `writeFileSync`/`cpSync` inside `src/` outside `src/safe-write.ts`
- No Bun-only APIs (`Bun.*`) inside `src/` (must run on Node >= 22)
- This file changes only in a commit of its own

## Enforced with numbers

| Dimension | Rule | Checked by | Runs at | Reason |
| --- | --- | --- | --- | --- |
| Types | errors <= 0 | `bun run typecheck` | edit | strict TypeScript (`noImplicitAny: true`) across backend and UI |
| Static & architecture gate | errors <= 0 | `bun run check` | edit | enforces zero circular value imports, `safe-write.ts` invariant, Node portability, `AGENTS.md` sync, UI bundle freshness, and secret scan |
| UI bundle parity | diffs <= 0 | `bun run ui --check` | edit | committed `src/ui/page.gen.ts` must match a fresh build |
| Node build | errors <= 0 | `bun run build` | pre-push | verifies shipped `dist/` ESM bundles build cleanly |
| Test suites | failed <= 0 | `bun run test` | pre-push | all 19 suites (unit, render, audio, MCP, CLI launchers, security writes, realmedia) |
| External browser E2E | failed <= 0 | `bun --no-install tests/ui-browser.ts` | pre-push | real Chrome under macOS `sandbox-exec` verifies UI, CSP, colour playback, and OS network containment |

## Measured and held

| Metric | Bound | Measured by | Reason |
| --- | --- | --- | --- |
| `AGENTS.md` size | <= 16384 bytes | `bun run check` | stays under the 16 KiB agent-harness truncation limit (measured: 8,623 bytes) |
| Value import cycles in `src/` | <= 0 | `bun run check` | keeps the module DAG acyclic (`parse` -> `color`/`schema` -> `layout` -> `validate` -> `model`) |

## Exceptions

| ID | Rule | Path | Reason | Removal condition |
| --- | --- | --- | --- | --- |
