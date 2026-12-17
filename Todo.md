# Zap Ai Tool — Todo

## Project setup

- [x] Set the app name to **Zap Ai Tool**.
- [x] Document the four-module product flow.
- [x] Add safety principles for local files and terminal tools.
- [x] Create a public GitHub repository with description and topics.
- [x] Select and record the final open-source license (MIT in `LICENSE`).
- [x] Choose Electron for the desktop shell after the architecture spike.

## Phase 1 — Foundation

- [x] Create the Electron desktop app shell with React/Vite renderer and secure preload bridge.
- [x] Add TypeScript formatting, type-check, build, and test scripts.
- [x] Define domain types for models, workspaces, tool calls, diffs, and tasks.
- [x] Add structured application logging and error reporting boundary.
- [x] Add a local settings store for model directory and workspace preferences.
- [x] Add the initial core test suite.

## Phase 2 — Model Management

- [x] Create the `Models/` directory convention and discovery boundary.
- [x] Scan for `.gguf` model files and expose metadata.
- [x] Implement model selection service boundary for the settings UI.
- [x] Implement the model settings dropdown in the desktop renderer.
- [x] Implement safe unload/load lifecycle for switching models.
- [x] Add model runtime health checks and actionable error state.
- [x] Test with Llama, DeepSeek, and Qwen-compatible GGUF models. (2026-12-17: Qwen2.5 Coder 1.5B, DeepSeek R1 Distill Qwen 1.5B, and Llama 3.2 3B Q4_K_M downloaded, SHA-verified, loaded, and completed through llama-server; Qwen 3B/7B still untested. See docs/model-compatibility.md.)
- [x] Connect the local `llama-server` backend with model load, health, and completion APIs.
- [x] Allow selecting a GGUF file directly from Downloads or any local folder.
- [x] Inspect GGUF metadata and family compatibility without loading weights (`npm run models:check`).

> Real-GGUF matrix run 2026-12-17 (docs/model-compatibility.md): Qwen/DeepSeek/Llama catalog files loaded and completed on Linux x64 CPU llama.cpp b13404. It found and fixed four bugs: guided install querying `releases/latest` (now scans for the first b-build with binaries; macOS Intel no longer published upstream), archive extraction refusing official `.so` symlinks, raw `/completion` prompting without the chat template (now `/v1/chat/completions`), and reasoning models returning empty `content`. Build/Agent quality at 1.5B on a throttled CPU is weak (no-op hunk rejected; agent action timeout); Qwen 3B/7B and Windows/macOS installs remain unverified.

## Phase 3 — Workspace & Context

- [x] Add the ignore-aware workspace tree/context builder.
- [x] Exclude secrets, build output, dependency folders, and oversized files by default.
- [x] Add folder picker and drag-and-drop workspace loading.
- [x] Build initial context preview and token-budget estimate UI.
- [x] Add project instructions and configurable ignore patterns.
- [x] Restore model and workspace settings across app restarts.
- [x] Load selected file content in the editor and filter the indexed file paths.
- [x] Persist and restore the last opened workspace and indexed-entry limit.
- [x] Add editable project instructions and ignore patterns with a Settings UI (`ZAP.md`, `.zapignore`).

## Phase 4 — Autonomous Loop

- [x] Define the task state machine types: plan → inspect → draft → validate → revise → complete.
- [x] Implement a read-only File Reader tool.
- [x] Implement a permissioned Terminal tool with command execution boundary.
- [x] Add tool-call approval policies and cancellation support.
- [x] Capture stdout, stderr, exit codes, and duration for each command.
- [x] Add bounded self-correction retry accounting to the task state machine.

> The new Agent mode connects model-generated structured actions to bounded file reads, exact-command native approval, terminal result feedback, stale-proposal validation, and bounded correction. Build mode remains a single completion request and does not invoke tools.

## Phase 5 — Human-in-the-Loop

- [x] Build a whole-file review dialog with per-file selection and batch approval.
- [x] Build a line-level side-by-side diff and hunk selection UI.
- [x] Implement Approve, Reject, and feedback flows.
- [x] Apply approved patches atomically with backup/rollback support.
- [x] Show the current session's approved changes and provide an Undo action.
- [x] Show recent agent, approval, and terminal activity in the Output panel.

## Phase 6 — Quality & Release

- [x] Add unit tests for model discovery, context building, and permissions.
- [x] Add end-to-end tests in a disposable fixture project.
- [x] Threat-model local command execution and prompt/tool injection.
- [x] Benchmark model loading and context performance (`npm run benchmark`, optional llama-server timing).
- [x] Add Windows NSIS installer configuration and `npm run package:win` script.
- [x] Add Linux x64 DEB configuration and `npm run package:deb` script.
- [x] Write user documentation and troubleshooting guides.
- [x] Add GitHub Actions Windows EXE artifact workflow for version tags and manual runs.
- [x] Publish raw `.exe` and `.deb` files directly to versioned GitHub Releases.

## Phase 7 — Renderer integration

- [x] Replace the sample editor source with the selected workspace file.
- [x] Connect search to indexed file paths, Source Control to reviewed changes, and Settings to persistent preferences.
- [x] Connect a user-invoked terminal to the selected workspace, including Windows shell support.
- [x] Display real command output and session activity instead of placeholder terminal text.
- [x] Support up to eight existing/new-file proposals in a transaction with rollback.
- [x] Connect model-generated Agent actions to local GGUF completions, protected file reads, and the task state machine.
- [x] Require explicit per-command native approval and feed bounded terminal results back to the local model.
- [x] Validate generated proposals against current disk state and return them to the human review flow without writing files.
- [x] Bound Agent reads, command attempts, model steps, retry count, context size, and execution budget; expired command approvals do not run.
- [x] Add read/write manual editor mode.
- [x] Add user cancellation/progress events during an in-flight Agent task.
- [x] Add sandboxed terminal execution and configurable command allow-list.
- [x] Add hosted AI provider integrations (OpenAI-compatible endpoint alongside the local llama.cpp runtime).
- [x] Add full-text project search and an actual Git status/diff integration.

> "Sandboxed terminal" here means workspace-confined execution with a scrubbed child environment, blocked dangerous patterns, timeouts, and a configurable allow-list. It is defense-in-depth, not an OS-level sandbox; see `docs/threat-model.md`.

## Phase 8 — One-click setup

- [x] Curated model catalog (Qwen Coder 1.5B/3B/7B, DeepSeek R1 Distill 1.5B, Llama 3.2 3B; Q4_K_M) with source repository, size, license, and RAM guidance; verified SHA-256 where the source publishes one, GGUF header validation always.
- [x] RAM-based recommendation: catalog entries are marked fits/tight/too-large for the machine and the best fitting coder model is flagged RECOMMENDED.
- [x] Model download manager: progress, cancel, resume from a `.part` file via HTTP Range, disk-space precheck, atomic rename, no silent overwrite of an existing model.
- [x] llama-server detection (LLAMA_SERVER_PATH, Zap-installed copy, then PATH) with status in Settings.
- [x] Guided llama-server install from official ggml-org/llama.cpp GitHub releases (Windows x64, Linux x64/arm64, macOS arm64/x64 CPU builds), GitHub digest verification when present, zip-slip/symlink-safe extraction into the per-user runtime folder, manual-install guidance where no prebuilt is known.
- [x] Settings one-click setup panel wiring runtime install, catalog download/resume, progress, and cancellation through the preload bridge.

> A catalog entry is not a compatibility test. Real files from each family produced completions through llama-server on 2026-12-17 (see docs/model-compatibility.md); Qwen 3B/7B remain untested. Guided install picks CPU builds on purpose; GPU builds remain a manual choice.

## Phase 9 — Repo map / smart context

- [x] Symbol extraction (functions, methods, classes, interfaces, types, constants, modules, with line numbers) and import extraction for TypeScript/JavaScript, Python, Go, Rust, Java/C#, C/C++, PHP, Ruby, and Dart. Line/regex based, no parser dependency; limits documented in `docs/smart-context.md`.
- [x] BM25 ranking over weighted path, symbol, import, and content tokens (camelCase/snake_case/path tokenization), with deterministic boosts for the selected file's imports/importers, same-folder matches, and test files when the request asks for tests.
- [x] Smart context selection: selected file first, related files within the token budget and file cap, repo-map summary (top symbols per file) included in Ask, Build, and Agent prompts instead of a plain file list.
- [x] Smart context panel: auto-selected files with score, matched terms/symbols, and reason; a file can be removed before sending and restored afterwards.
- [x] Cached repo index per workspace, invalidated when any indexed file's size/mtime changes or files are added/removed; bounded reads (entry limit, 256 KB per file, 32 MB total, oversized files indexed by path only). Protected paths (secrets, credentials, dependencies, build output, project config) and binary files are never indexed.
- [x] Benchmark entries for repo index build and smart-context query (`npm run benchmark`), plus a generated 500-file index+query test.
- [x] CI-on-push workflow prepared (`.github/workflows/ci.yml`: format, type-check, test, build on Ubuntu + Windows for pushes to main and pull requests). Workflow files must be uploaded through the GitHub web UI; the connector route returns 403 for workflow paths.

> Ranking is lexical (BM25), not semantic — there are no embeddings and no network calls. Whether smart context improves real model answers has not been measured yet; fixture tests prove deterministic selection only. Real-GGUF matrix: see docs/model-compatibility.md.

## Phase 10 — @file mentions + slash commands

- [x] `@file` mentions in Ask/Build/Agent prompts: fuzzy picker over indexed workspace files (keyboard up/down/enter/tab/esc, mouse), quoted `@"path with space"` support, removable chips, force-included after the selected file and deduplicated against smart-context picks while counting against the token budget.
- [x] Protected-path boundary for mentions: secrets, credentials, dependencies, build output, human-owned project config, and binary files are refused with the reason shown; unindexed mentions are reported, never silently dropped.
- [x] Slash commands `/explain`, `/fix`, `/test`, `/refactor`, `/docs` with picker UI and one template module; text after the command (including @mentions) becomes the request focus; unknown commands are reported with the available list and not sent.
- [x] Pure parser module (`src/promptCommands.ts`) shared by renderer, main process, and tests; docs in `docs/prompt-commands.md`.

## Phase 11 — Partial patches (unified diff)

- [x] Unified-diff proposal format for Build and Agent (`{"patch": "..."}`, raw, or ```diff-fenced), preferred in prompts for small/localized changes; whole-file JSON kept for new files and near-total rewrites; mixing formats refused.
- [x] Strict pure parser/applier (`src/unifiedDiff.ts`): workspace-confined paths, protected/project-config refusal, max 8 files / 32 hunks per file / 64 total, exact context matching with unique-offset search, ambiguous or mismatched context rejects the whole patch with a clear reason, no partial apply.
- [x] Create/delete via `/dev/null` (deletion is a real file removal with backup/rollback; partial hunk selection turns it back into an edit), renames refused with delete-plus-create guidance, `\ No newline at end of file` and CRLF round-trip.
- [x] Patch results are ordinary reviewed diffs: existing hunk review, transactional apply, backup and rollback reused; docs in `docs/partial-patches.md`.

## Phase 12 — Agent v2 plan/test-fix loop

- [x] Plan-first Agent runs: model returns a validated 1–8 step plan shown in the panel; user approves, edits (one step per line), or cancels before any tool/patch step; invalid plans retry once then stop.
- [x] Per-iteration patch review gate reusing the existing review dialog, hunk selection, transactional apply, backup and rollback; rejection feedback returns to the model. Nothing auto-applies.
- [x] Optional user-configured test command (persisted setting) run after each applied patch through the existing terminal policy (blocked patterns, allow-list, approval prompt, timeout/output caps); failures are summarized (ANSI stripped, tail-capped) and fed back for a fix iteration.
- [x] Max iterations configurable 1–5 (default 3); clear stop conditions (tests pass, no test command, limit reached, cancel/Stop mid-run including open gates); timeline UI with plan-step status, iteration count, and test results.
- [x] Pure state-machine helpers (`src/agentV2.ts`) with fake-model/fake-runner tests: plan parse, edit/cancel, test-pass stop, test-fail loop, iteration limit, patch-reject feedback, disallowed test command; docs in `docs/agent-v2.md`.

## Phase 13 — Approve-gated Git stage/commit

- [x] Source Control checkboxes stage/unstage per file (`git add`/`git reset` argument arrays, no shell, same env/`safe.directory`/`git.exe` handling as status); staged-then-edited files show `STAGED+EDITED` and re-stage the newer version.
- [x] Commit message input with model suggestion from staged paths/statuses only (no file contents) plus deterministic local fallback; commit requires a confirm dialog listing the exact staged files and message, and the backend refuses if the index changed since confirmation.
- [x] Guardrails: protected paths (`.env`, credentials, keys, build output) cannot be staged in Zap, warn and block commit when staged outside it, unstage allowed; only git-reported changed paths inside the workspace (ignored files never force-added, traversal/absolute refused); conflicts refused; hooks run (never `--no-verify`), no amend/force/push; docs in `docs/git-write.md`.
