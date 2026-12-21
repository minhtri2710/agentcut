# Security model — agentcut

Threat model used to judge security-scan findings. Facts marked *(user)* were confirmed by the maintainer; unmarked facts are inferred from the code. Keep it current when trust boundaries, roles or deployment change.

## Overview and trust boundaries
Agent-first video editor (TypeScript, Bun/Node, Skia, FFmpeg). Driven by a CLI (`src/cli.ts`) and an MCP server over **stdio** (`src/mcp.ts`), both on top of `src/api.ts`. Optional local web UI (`agentcut ui`, `src/ui.ts`) listening on `127.0.0.1:4810` (and optional multi-project dashboard `startDashboard` on folders with no `project.json`) with:
- Host allowlist (`127.0.0.1:<port>` / `localhost:<port>`), rejection of any `Sec-Fetch-Site` other than `same-origin` or `none` (so `cross-site` and `same-site`, e.g. a page on another local port; except top-level `/` navigation; a client that sends no `Sec-Fetch-Site`, like the CLI or curl, is served), `Origin == Host` + strict `Content-Type` (`application/json` or `application/octet-stream` for `/api/upload`) on POST;
- the heavy compute routes (`/api/peaks`, `/api/sheet`, `/api/review`, `/api/transcript`, `/api/layout`) share a limit of 2 at a time and stop when their request goes away;
- `..` (splitting `/` and `\`) and NUL path rejection;
- `/files/` limited to `renders/` and `previews/` with `realpath` check; served files (`/files/`, `/media/`, `/api/library/`) carry `Content-Security-Policy: sandbox; frame-ancestors 'none'`; UI HTML carries strict `default-src 'self'` CSP + `X-Frame-Options: DENY` + `X-Content-Type-Options: nosniff`;
- `/api/upload` bounded by `AGENTCUT_UPLOAD_MAX_MB` (default 4096 MB; 0 = no limit), staged in `.agentcut/tmp` and hard-linked into `media/` without overwriting;
- `/api/duplicate` validates the source `project.json` first, refuses symlinked folders/entries, writes via `safe-write.ts`, and rolls back on failure;
- Chat panel (`src/chat.ts`) spawns a locally installed agent CLI (`claude`, `pi`, `omp`, `devin`) writing any scratch MCP config through `safe-write.ts`, and connects it to an `agentcut-mcp` process with `AGENTCUT_LOCK_PROJECT=1` (disabling `create_project`/`open_project` and confining `view_image`, `audio_check source`, `import_files` paths and every output path, `suggest_layout out` included, to the open project root). Media read by `probe_media`, `analyze_*`, `transcribe` and the ops may live anywhere (the user's own files); none of them writes outside the project or the caches. Each MCP tool's effect and checks (confined paths, review mode, chat scope, lock) are declared in one table, `TOOL_POLICY` in `src/mcp.ts`, and applied before its handler runs; a tool without an entry stops the server from starting.

Boundaries: AI agent / user → CLI/MCP (same OS user); browser on the same machine → UI server / dashboard; UI server → local agent CLIs (chat panel, ACP permission broker allowing only `mcp_agentcut_*` tools) → locked MCP server; project.json and imported media files → parsers (FFmpeg, Skia, Lottie JSON, SRT); app → external processes (`ffmpeg`, `say`/SAPI/espeak, `uv run` Python vision helper with model downloads gated by `allow_download` + pinned sha256/size); app → HTTP TTS endpoint (`AGENTCUT_TTS_URL`/`AGENTCUT_TTS_KEY` via built-in `fetch`, single-line key check).

## Components
| Component | Code |
|---|---|
| Edit Core | `src/api.ts`, `src/ops*.ts`, `src/model.ts`, `src/parse.ts`, `src/project.ts`, `src/safe-write.ts`, `src/jobs.ts` |
| Media & Render | `src/media.ts`, `src/ffinput.ts`, `src/encode.ts`, `src/render.ts`, `src/frame-cache.ts`, `src/segment-worker.ts`, `src/subtitles.ts`, `src/export.ts`, `src/captions.ts` |
| Local UI & Chat | `src/ui.ts`, `src/chat.ts`, `src/library.ts`, `src/ui/**` |
| MCP & CLI | `src/mcp.ts`, `src/cli.ts`, `scripts/**` |
| External Helpers | `src/tts.ts`, `src/vision.ts`, `src/vision-py.ts`, `src/prepare.ts`, `src/feedback.ts` |

## Assets
User's local files (anything the OS user can read/write), the TTS API key, local machine integrity.

## Attackers that matter
- *(user)* AgentCut runs only on the user's own machine with the user's own projects and media; no project.json, media, SRT or Lottie file comes from an untrusted source, and the tool is not exposed to other users or the network. Attackers who supply crafted projects/media are **out of scope**.
1. A malicious web page in the user's browser attacking the local UI (DNS rebinding, CSRF, path traversal, same-origin XML/HTML script execution).
2. *(out of scope per user)* Untrusted inputs opened by the agent: a shared `project.json` or crafted media/SRT/Lottie — argument injection into ffmpeg, path traversal in asset paths, writes outside the project.
3. Prompt-injected agent calling ops (especially in the UI chat panel where tool calls are auto-approved) — mitigated in chat by `AGENTCUT_LOCK_PROJECT=1`, and in ACP (`devin`) by running it in Code mode (`accept-edits`; never smart mode, which runs what a model judges safe without asking) from the scratch folder `.agentcut/chat/devin`, so every shell command and every write outside that folder comes back as a permission request, and allowing only `mcp__agentcut__*` permission requests (known CLI-side limitation: `pi` starts user-configured global MCP servers though only `codemode` and `mcp__agentcut*` tools are enabled).
*(user)* Runs locally for one user; the standalone MCP/CLI caller is trusted with the user's own permissions.

## Out of scope / accepted risk
- *(user)* Attackers who supply crafted projects or media (see above).
- Another local user can create `/tmp/agentcut-<uid>` first (the reapers' child-list dir when neither XDG_RUNTIME_DIR nor TMPDIR points elsewhere, as on a shared Linux /tmp) and so stop this user's tools from starting: AgentCut refuses a dir it does not own with mode 0700 (`unsafe_runtime_dir`) instead of using it, so the cost is a denial of service, never a pid it would kill.

## Open questions
- Is the local UI (`agentcut ui`) ever opened while browsing untrusted sites? The malicious-web-page attacker stays in scope until answered.
