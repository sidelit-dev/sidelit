# Changelog

## 0.5.0

Initial public release of `sidelit`.

- Zero-runtime-dependency Node.js 24.3+ CLI and agent skill driving OpenAI Codex (`codex app-server`), Google Antigravity (`agy acp`), and Claude Code (`stream-json`) over their native wire protocols with detached per-session background workers and native thread/session resume.
- Zero-config vendor CLI defaults with optional lazy-loaded `~/.sidelit/config.json` (`permission`, per-agent `defaults`, single-hop `aliases`), keeping requested `model`/`effort` separate from protocol-observed settings (`Meta` v4) and isolating config errors from session-management commands.
- Full session lifecycle and diagnostics (`start`, `send`, `wait`, `read`, `stop`, `list`, `quota`, `clean`, `doctor`, `version`, `help`) with human-readable `name=value` output, running-state `thinking`/`preview` progress in `read`, structured `--json` envelopes, and `cleanup=confirmed|unconfirmed` reporting verifying `taskkill /T /F` exit `0` plus root-process exit on Windows and process-group + descendant exit on POSIX (detached background processes are not tracked).
- Private POSIX `0o700`/`0o600` session storage, preemption-safe external atomic lock directories, Windows `.cmd`-free process spawning, Windows-to-WSL forwarding (`scripts/wsl.mjs`), offline local installer (`tools/install.mjs`), and Claude Code plugin marketplace manifest (`.claude-plugin/marketplace.json`).
