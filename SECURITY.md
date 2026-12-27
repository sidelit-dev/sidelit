# Security Policy

## Supported Versions

Only the latest `0.5.x` release on `main` receives security fixes.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities. Report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/sidelit-dev/sidelit/security/advisories/new) with reproduction steps, affected OS/CLI versions, and impact.

## Security Model & Trust Boundaries

- **Vendor credentials**: `sidelit` never stores, logs, or transmits vendor OAuth tokens or API keys. It spawns the official `codex`, `agy`, and `claude` CLIs already installed on `PATH` and relies on their native sign-in state (for Claude Code, session-scoped `CLAUDE_CODE_*` variables are stripped when a Claude parent marker—`CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT`—is present, and when `ANTHROPIC_API_KEY` is set in the environment, `sidelit` checks its 20-character suffix in memory against `~/.claude.json`'s `customApiKeyResponses` so keys previously rejected in Claude Code are not passed through).
- **Plaintext local session data**: prompts, tool call summaries, metadata (`meta.json`), live progress (`live.json`), events (`events.jsonl`), and replies (`reply-<n>.md`) are written as plaintext under `~/.sidelit/sessions/<id>/` (or `$SIDELIT_HOME/sessions/<id>/`). Redact sensitive content before sharing session files, and run `sidelit.mjs clean` to prune old sessions.
- **Filesystem & loopback isolation**: on POSIX systems, `sessions/`, per-session folders, and lock directories are created with mode `0o700` and session files with mode `0o600`; on Windows, access inherits the current user profile's NTFS ACLs. Each per-session background worker listens only on `127.0.0.1` and requires a per-launch random Bearer token stored in `meta.json` (never exposed in CLI or `--json` output).
- **Execution permissions (`write` vs `readonly`)**: default `write` is not a uniform filesystem sandbox across vendors. `codex` enforces its `workspace-write` sandbox; `agy` runs `acp --dangerously-skip-permissions` (unrestricted local shell/file access except `agy.security.warning` prompts, warning when workspace `.agents/{hooks.json,mcp_config.json}` is present); and `claude` runs `--permission-mode auto` (disallowing interactive/external tools and MCP, while loading user and project `CLAUDE.md`, settings, and hooks). Under `--permission readonly`, `agy` denies all permission prompts and refuses startup if `~/.gemini/antigravity-cli/settings.json` sets an auto-proceed `toolPermission` mode (anything other than unset, `request-review`, or `strict`) or non-`read_file` `permissions.allow` rules, or if the workspace defines `.agents/hooks.json` or `.agents/mcp_config.json`; host `~/.gemini/config/mcp_config.json` is still loaded by `agy acp` in both modes and surfaced via a warning. Under `--permission readonly`, `claude` passes `--setting-sources user` so target-repo `.claude/settings.json` hooks do not execute. All `quota` probes run from `os.tmpdir()` (`claude` with `--setting-sources user`) so probing quotas inside an untrusted repo never runs project hooks. Treat sub-session output as untrusted data, restrict to `--permission readonly` on `claude` or `agy` when command execution is unwanted (`codex` `readonly` runs inside its read-only sandbox and can still execute non-mutating shell commands; avoid `codex` or use an isolated container or VM when policy forbids any local command execution).

## Contribution Policy

`sidelit` is open source under the MIT License for anyone to use, inspect, and fork. To keep the zero-dependency codebase minimal and auditable, external pull requests are closed automatically; please report bugs or design feedback via GitHub Issues or Discussions (or Private Vulnerability Reporting for security issues).
