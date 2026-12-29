# Protocol reference

Architecture, configuration, vendor wire protocols, and on-disk session files for `sidelit` v0.5 (Codex CLI >= 0.148, agy >= 1.5.15, Claude Code >= 2.1.220).

## 1. Layers & configuration

- `scripts/sidelit.mjs` checks Node.js 24.3+ and runs `cli/main.ts`.
- Each session owns one detached background worker (`host/worker.ts`) running the state machine (`host/session.ts`) and writing files under `~/.sidelit/sessions/<id>/` (or `$SIDELIT_HOME/sessions/<id>/`).
- `send` and `stop` call the worker over loopback HTTP (`127.0.0.1`, random Bearer token in `meta.json`). `wait`, `read`, `list`, and `clean` read disk files and probe worker liveness.
- A worker exits after 60 idle minutes, on `stop`, or when its CLI exits. The next `send` relaunches a worker and resumes via `nativeId`.
- `protocol/adapters/` isolates vendor wire protocols behind `Agent`/`Session`/`Sink` (`protocol/types.ts`), while `protocol/spawn.ts` and `host/coordinator.ts` strip parent-session environment markers.
- **Requested vs. observed settings**: `meta.model` and `meta.effort` store explicit user/config overrides (`null` means honor the vendor CLI's native default). `meta.observed` records `{ model?, effort? }` reported by the CLI during handshake or active turns and never overwrites `meta.model`/`meta.effort`, so observed models never become implicit overrides on later `send` turns. Switching model without `--effort` clears the requested effort, because levels differ by model.
- **Optional config (`~/.sidelit/config.json`)**: lazy-loaded on `start`, `send` with `--model`/`--effort`, `help`, and `doctor` (never cached across calls; missing file returns `{}`). Schema allows only `permission` (`"write" | "readonly"`), `defaults` (per-agent `{ model?, effort? }`), and `aliases` (single-hop case-insensitive map). Broken config throws `code: "config"` without blocking `stop`, `wait`, `read`, `list`, `quota`, or `send` without model/effort flags.

## 2. Starting and stopping CLIs

- **Command resolution** (`protocol/spawn.ts`): on Windows, prefers `<name>.exe` over npm `<name>.cmd` shims and unpacks `.cmd` shims directly—handling both Node script shims (`node.exe <script>`) and native `.exe` npm shims—without spawning `cmd.exe`. On POSIX, checks effective execute permission (`X_OK`), preserves symlink paths for non-shebang executables (e.g. Volta shims), and keeps `#!` interpreter paths uncanonicalized (e.g. busybox `/bin/sh`) while resolving the script target via `realpath`.
- **Environment**: strips known parent session markers (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`/`CODEX_SESSION_ID` and related Codex session markers, `ANTIGRAVITY_*`, `AI_AGENT`, `ELECTRON_RUN_AS_NODE`, `CHROME_CRASHPAD_PIPE_NAME`, `SIDELIT_COMMAND`, `SIDELIT_KEEP_ALIVE`), strips session-scoped `CLAUDE_CODE_*` variables when a Claude parent marker (`CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT`) is present while preserving user auth/config and enterprise TLS/proxy/feature variables (such as `CODEX_HOME`, `CODEX_CA_CERTIFICATE`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_GIT_BASH_PATH`, `CLAUDE_CODE_CA_CERTS`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`, `CLAUDE_CODE_PROXY*`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_SKIP_*_AUTH`, `CLAUDE_CODE_DISABLE_*`, `CLAUDE_CODE_ENABLE_*`, `CLAUDE_CODE_MAX_*`, `CLAUDE_CODE_API_KEY_*`, `CLAUDE_CODE_SHELL*`, `CLAUDE_CODE_TMPDIR`, `CLAUDE_CODE_SUBAGENT_MODEL`), and for Claude Code checks `ANTHROPIC_API_KEY` against `~/.claude.json`'s `customApiKeyResponses` so previously rejected keys are not passed through. Workers export `SIDELIT_SESSION=<id>` so nested `start`/`send`/`stop`/`clean` fail with `nested`.
- **Stopping**: requests graceful turn cancel (up to 5 s), then terminates the process group and enumerable descendants at teardown time (`taskkill /T /F` on Windows; process group + enumerable descendants SIGTERM -> SIGKILL on POSIX). If a POSIX root CLI process has already exited before teardown, `close()` reports `cleanup=unconfirmed` without signaling the exited PID's process group to avoid PID-reuse hazards. Reports `cleanup=confirmed` only when `taskkill /T /F` exits `0` and the root process exits on Windows, or when the process group and enumerable descendants exit on POSIX (processes that escaped the observable parent-child tree cannot be guaranteed); otherwise reports `cleanup=unconfirmed` (with `leftoverPid` if the root CLI process is still alive).

## 3. Vendor protocols

All zero-token `quota` and `models` probes run from `os.tmpdir()` so probing inside an untrusted repository never triggers project hooks.

- **Codex (`codex app-server`)**: newline-delimited JSON-RPC (without `"jsonrpc": "2.0"`). Isolates plugins, apps, MCP servers, and Windows login shell via `config/read` + thread config overrides. `write` (default) = `workspace-write` + `on-request` + `auto_review`; `readonly` = `read-only` sandbox + `never` approval. On native Windows, default `write` sessions require `[windows] sandbox = "unelevated"` (or `"elevated"`) in `~/.codex/config.toml`. Marks `commentary` messages separately from final answers. Syncs `--title` on new sessions and thread forks via `thread/name/set` (resumed threads keep their existing native title). `close()` sends `thread/unsubscribe` to release the writer lock cleanly. Resume unarchives archived threads, retries transient lock errors with backoff, and falls back to `thread/fork` (preserving full history and updating `nativeId`) if an external writer still holds the thread. When only the model changes, the thread would keep its old effort, so the adapter sends the new model's default if `model/list` says it lacks that level. The `doctor` sign-in check opens an `ephemeral` thread. Zero-token probes: `account/rateLimits/read` (`quota`) and paginated `model/list` (`models`), launched with `-c approval_policy=on-request -c features.plugins=false`.
- **Antigravity (`agy acp`)**: JSON-RPC 2.0 ACP. `write` (default) = `acp --dangerously-skip-permissions` (unrestricted local shell/file access; approves non-flagged `allow_once`, blocks `agy.security.warning` prompts; warns when workspace `.agents/{hooks.json,mcp_config.json}` is present); `readonly` = `acp` (all permission requests denied, ending the turn; refuses startup if `~/.gemini/antigravity-cli/settings.json` sets an auto-proceed `toolPermission` mode outside `request-review`/`strict` or non-`read_file` `permissions.allow` rules, or if workspace `.agents/{hooks.json,mcp_config.json}` exists). Host `~/.gemini/config/mcp_config.json` is loaded by `agy acp` in both modes and surfaced via warning. Isolates `TEMP`/`TMP` per session; detects standalone `⚠` provider/quota/auth failure lines. Zero-token `quota` probe pre-checks `agy --version >= 1.5.22` before running `agy usage --output-format json`; the `models` probe reads `session/new` config options. Teardown sends `session/close` when the CLI advertises it, so no empty conversations stay behind (closed conversations can still be resumed).
- **Claude Code (`claude -p --input-format stream-json --output-format stream-json`)**: `write` (default) = `--permission-mode auto` with external/interactive tools disallowed; `readonly` = `--permission-mode default --tools Read,Grep,Glob --setting-sources user`. Uses `--strict-mcp-config` (falls back to disallowing `mcp__*` if enterprise MCP config rejects it). Prefixes prompts beginning with `/` with a space so Claude treats them as prompt text rather than a local CLI slash command. Syncs `--title` on new sessions via best-effort `rename_session` (resumed sessions keep their existing native title). Applies requested model/effort via `set_model` + `apply_flag_settings` + `get_settings`. Zero-token `quota` probe runs from `os.tmpdir()` with `--setting-sources user` and sends control request `get_usage` after `initialize`; the `models` probe sends `get_settings` instead.

### Usage and errors

| Field (`lastTurn.usage`, `turn_end.usage`) | Meaning |
| --- | --- |
| `inputTokens` / `outputTokens` | Totals of the turn; `inputTokens` includes cached and cache-write tokens |
| `cachedInputTokens` | Input read from cache |
| `cacheWriteInputTokens` | Input written to cache (omitted when zero or unreported) |
| `cacheWrite1hInputTokens` | The part of `cacheWriteInputTokens` with a 1-hour lifetime; the rest is 5-minute |
| `costUsd` | Claude only: its own estimate for the turn, subagents included |

- Claude restates cumulative `total_cost_usd` and `modelUsage` on every result, and a resumed conversation restores them. Each turn reports the difference to the previous turn. Without a baseline (first turn after a worker relaunch, or totals that went down), `costUsd` is omitted and tokens cover the main loop only.
- `lastTurn.model` and `turn_end.model` name the model observed in that turn, including a Codex reroute.
- `kind=quota` means waiting, switching model, or more credit helps (usage, rate, and spend limits). A full context window, a spent session budget, and Claude's turn or budget limit are `kind=other` with a `hint`; an unknown model is `kind=config`.

## 4. Session storage, permissions & cleanup

Storage root: `<SIDELIT_HOME or ~/.sidelit>/sessions/` (POSIX directory mode `0o700` for `sessions/`, each `sessions/<id>/`, and lock directories; existing `homeDir()` is not `chmod`ed; all session files, temp files, and lock owner token files are written with mode `0o600`).

| Path | Contents |
| --- | --- |
| `sessions/<id>/meta.json` | Session metadata (`v: 4`), nullable requested `model`/`effort`, `observed` (`{ model?, effort? } \| null`), `status` (`starting`/`running`/`idle`), `lastTurn` (`done`/`stopped`/`interrupted`/`error`), worker `workerPid`/`port`/`token`, `cleanup`/`leftoverPid` |
| `sessions/<id>/events.jsonl` | Append-only events (`input`, `text`, `tool`, `notice`, `turn_end`, `handshake_failed`) |
| `sessions/<id>/reply-<n>.md` | Final non-empty text of turn `n` (capped at 200,000 chars per turn) |
| `sessions/<id>/live.json` | Live progress (`lastFrameAt`, `lastProgressAt`, `runningTools`, `preview`, `thinking`); `stalled=true` is reported only when `noProgressSec > stallAfterSec` and `runningTools === 0` (hung tools with `runningTools > 0` are caught via `wait --timeout` + `read <id> --events`) |
| `sessions/<id>.launch.lock` | External atomic lock directory (`mkdir`, `0o700`) holding a `<pid>-<nonce>` owner token file for per-session launch/delete mutual exclusion; lives outside `sessions/<id>/` so `send` never recreates a cleaned session directory |
| `sessions/<id>/worker.lock` | Atomic lock directory (`mkdir`, `0o700`) holding a `<pid>-<nonce>` owner token file for worker mutual exclusion inside the session folder |

- **Session cleanup (`clean [--days <n>] [--dry-run]`)**: prunes idle session directories older than `--days` (default `30`, min `1`) by `meta.updatedAt`. Never deletes symlinks or non-session files/directories under `sessions/`; skips `recent`, `active`, `unconfirmed` sessions whose `leftoverPid` is still alive (removing expired `unconfirmed` sessions once their `leftoverPid` is no longer alive), `busy`, and `invalid` entries. On live runs, claims external `<id>.launch.lock`, re-verifies metadata and `worker.lock`, atomically renames `sessions/<id>` to `<id>.deleted-<pid>-<hex>`, removes it recursively, and sweeps orphaned `.deleted-*` folders and stale `.launch.lock` directories.

## 5. Coordinators

- **Owner**: `CODEX_THREAD_ID`, else `CLAUDE_CODE_SESSION_ID`, else `ANTIGRAVITY_CONVERSATION_ID` (falls back to current directory). `scripts/wsl.mjs` forwards these and `CLAUDECODE` through `WSLENV`.
- **Sandbox**: probes a reserved IP (`192.0.2.1:443`); immediate `EACCES`/`EPERM` fails with `no_network`.
- **Reaping coordinators & WSL bridges**: when `ANTIGRAVITY_AGENT` or `SIDELIT_KEEP_ALIVE` is set, commands that launch a worker print `keepRunning=true` and stay alive until the worker exits so the worker is not reaped or dropped when a WSL connection closes.
- **Wrapper self-routing**: when `SIDELIT_COMMAND` is set (e.g. by `scripts/wsl.mjs`), printed `next:` hints use it as the command prefix instead of `node "<path>/sidelit.mjs"`.

## 6. JSON CLI contract (`--json`)

Every command accepts `--json` (before or after the command name) and prints exactly one stdout line (with empty stderr, except on `wait` which writes periodic `{"keepalive":true,"elapsedSec":<n>}` JSON lines to stderr while waiting):

- **Success** (exit `0`): `{"ok":true,"result":{...,"next":"..."}}`
- **Error** (exit `1`): `{"ok":false,"error":{"code":"...","message":"...","next":"...","id":"..."}}`

Contract rules for external read-only consumers (such as local dashboards):

- **Use `--json`, never raw `meta.json`**: `meta.json` holds internal worker control credentials (`port`, `token`) and raw persisted state that may belong to a dead worker. `--json` commands (`version`, `list --all`, `read`, `quota`, `models`, `clean --dry-run`, `doctor`) strip `port`, `token`, and `owner` and resolve live worker liveness via `viewOf()`. Directory watchers on `sessions/` should only trigger debounced `--json` reads.
- **Omission semantics**: session objects serialized via `nest()` (`start`, `send`, `wait`, `read`, `stop`, `list`) omit fields whose value is `null`, `undefined`, or `false` (for example, `read --json` and `list --json` include `requestedModel`/`requestedEffort` when non-null—omitted means the session defers to the vendor CLI's native default—and `model` shows `lastTurn.model ?? observed.model ?? requestedModel`, whereas lifecycle commands `start`, `send`, `wait`, `stop` return compact status projections). Direct diagnostic payloads (`doctor`, `quota`, `clean`) retain explicit boolean values such as `ok: false` or `dryRun: false`.
- **Pagination & live drafts**: `list --json` includes `total` (total matching sessions before `--limit`, default `20`). While `status === "running"`, `read <id> --json` includes `live: { turn, thinking?, preview? }` when live progress is available, and omits `live` once `idle`.
- **Compatibility**: within `0.x`, `--json` fields evolve additively; consumers must ignore unknown fields and unknown event types.
