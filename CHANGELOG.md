# Changelog

## 0.5.1

- **Models**: new zero-token `models [<agent>...]` command listing each CLI's models and per-model effort levels (paginated Codex `model/list`; `defaultEffort` only on the model it belongs to; Claude `overflow`, `supportsFastMode`, `supportsAutoMode`). Works on Claude installations with an enterprise MCP configuration.
- **Usage**: `lastTurn.usage` and `turn_end.usage` add `cacheWriteInputTokens`, `cacheWrite1hInputTokens`, and Claude's whole-tree `costUsd` per turn (omitted when it cannot be told apart from restored spend, such as on the first turn after a resume). Claude token counts now include subagents. Both also carry the `model` observed in that turn.
- **Errors and notices**: Codex rate, spend, budget, context, and missing-model failures and Claude turn and budget limits get their own kind and recovery hint; Codex reroutes and Claude rate-limit warnings, refusals, lost writes, and status messages appear as notices. Claude API error details survive a cancelled command, and `quota` shows the Antigravity plan.
- **Sessions**: `list --json` and `read --json` add `ownerKey` and `coordinator`, also for sessions started through `wsl.mjs`. `send --model` without `--effort` no longer carries over an effort chosen for the previous model.
- **Hygiene**: `doctor`, `models`, and `stop` close the sessions they open instead of leaving empty ones behind, and short Codex probes no longer start plugins.

## 0.5.0

Initial public release of `sidelit`.

- Zero-runtime-dependency Node.js 24.3+ CLI and agent skill driving OpenAI Codex (`codex app-server`), Google Antigravity (`agy acp`), and Claude Code (`stream-json`) over their native wire protocols with detached per-session background workers and native thread/session resume.
- Zero-config vendor CLI defaults with optional lazy-loaded `~/.sidelit/config.json` (`permission`, per-agent `defaults`, single-hop `aliases`), keeping requested `model`/`effort` separate from protocol-observed settings (`Meta` v4) and isolating config errors from session-management commands.
- Full session lifecycle and diagnostics (`start`, `send`, `wait`, `read`, `stop`, `list`, `quota`, `clean`, `doctor`, `version`, `help`) with human-readable `name=value` output, running-state `thinking`/`preview` progress in `read`, structured `--json` envelopes, and `cleanup=confirmed|unconfirmed` reporting verifying `taskkill /T /F` exit `0` plus root-process exit on Windows and process-group + descendant exit on POSIX (detached background processes are not tracked).
- Private POSIX `0o700`/`0o600` session storage, preemption-safe external atomic lock directories, Windows `.cmd`-free process spawning, Windows-to-WSL forwarding (`scripts/wsl.mjs`), offline local installer (`tools/install.mjs`), and Claude Code plugin marketplace manifest (`.claude-plugin/marketplace.json`).
