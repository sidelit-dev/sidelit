# sidelit

**An Agent Skill for cross-model code review and delegation through the coding CLIs you already use.**

*Five lights from the same angle can miss the same scratch. Move one to the side.*

Install `sidelit` into your primary coding agent (**Claude Code**, **Codex**, or **Antigravity**) and stay in that one workspace while it dispatches your other signed-in CLIs in parallel—over native wire protocols (`codex app-server`, `agy acp`, Claude `stream-json`), with zero runtime dependencies and no API-key proxies.

> **Companion UI**: Pair `sidelit` with [**`sidelit-web`**](https://github.com/sidelit-dev/sidelit-web) (`npx sidelit-web`) for a local collaboration timeline, live quota cards, Doctor UI, and offline multi-agent usage analytics.

## Quick Start

**Prerequisites**: Node.js `>= 24.3` and at least two signed-in CLIs on `PATH` among `codex` (`>= 0.148`), `agy` (`>= 1.5.15`; `>= 1.5.22` for `quota`), and `claude` (`>= 2.1.220`). Each peer run uses your own CLI sign-in and quota.

Pick **one** install method (to avoid loading the skill twice):

```sh
# 1. Cross-agent Skills CLI
npx skills add sidelit-dev/sidelit

# 2. Claude Code plugin marketplace (inside Claude Code)
/plugin marketplace add sidelit-dev/sidelit
/plugin install sidelit@sidelit

# 3. Local clone copy (~/.claude/skills/sidelit and/or ~/.agents/skills/sidelit)
node tools/install.mjs
```

Verify CLIs, sign-in state, and sandbox readiness in one command, then restart your coordinating agent:

```sh
npx sidelit doctor
```

No config files or slash commands required—just ask your coordinator in plain language (any language) to involve another CLI, e.g. *"Have Codex blind-review this diff"* or *"Run Claude and Codex in parallel on this PR"*.

## How It Works

Ask your coordinator in plain language:

> "Sidelight this PR: run a blind review with Codex on failure modes and state races, and Claude on architecture and subtraction."

Your coordinator launches both peers in parallel (`start`), waits for completion (`wait`), and reads each report independently (`read`)—keeping persistent resumable threads via native session IDs.

**Real example from developing `sidelit` itself:**
- The **failure-mode pass** caught a race between `send` acquiring `sessions/<id>/launch.lock` and `clean` deleting `sessions/<id>/`, leaving a ghost directory with no `meta.json`.
- A single-model fix typically piles retries and defensive snapshots onto `clean`.
- The **subtraction pass** spotted the root cause: the lock lived inside the directory being deleted. Moving it to `sessions/<id>.launch.lock` eliminated the race with *less* code.

## Commands

Every command outputs `name=value` lines plus a `next:` hint, or a single JSON envelope with `--json`.

| Command | Usage | Purpose |
| --- | --- | --- |
| `start` | `start --agent <codex\|agy\|claude> [--permission write\|readonly] [--model <m>] [--effort <e>] [--cwd <dir>] [--add-dir <dir>]... [--title <t>] [--resume <nativeId>] <prompt>` | Start a persistent sub-session (`--prompt <text>`, `--prompt-file <path>`, or `--prompt -`) |
| `send` | `send <id> [--model <m>] [--effort <e>] <prompt>` | Send the next turn once `idle` (auto-resumes worker if needed) |
| `wait` | `wait [<id>...] [--any] [--timeout <sec>]` | Block until sessions become `idle` or newly `stalled` (default `50s`, max `3600s`) |
| `read` | `read <id> [--full] [--events [--since <seq>]] \| read <id>... --turns` | Read status, live progress, event stream, batch turn summaries, or completed reply (`reply-<n>.md`) |
| `stop` | `stop <id>...` | Cancel active turn, terminate the worker process tree, and report `cleanup=confirmed\|unconfirmed` |
| `list` | `list [--all] [--limit <n>]` | List coordinator's sessions (or all with `--all`; default `20`) |
| `quota` | `quota [<agent>...]` | Probe live rate-limit windows and credits without spending tokens |
| `models` | `models [<agent>...]` | List each CLI's models and reasoning efforts (`--json`) without spending tokens |
| `clean` | `clean [--days <n>] [--dry-run]` | Safely prune idle sessions older than `<n>` days (default `30`) |
| `doctor` | `doctor` | Check Node, config, CLI versions/auth, sandbox readiness, and leftover PIDs |
| `version` / `help` | `version` / `help` / `<cmd> --help` | Print version, usage, and active config defaults/aliases |

## Optional Configuration (`~/.sidelit/config.json`)

Zero-config by default (each CLI uses its native defaults). To pin defaults or short aliases, create `~/.sidelit/config.json` (or `$SIDELIT_HOME/config.json`):

```json
{
  "permission": "write",
  "defaults": {
    "codex": { "model": "gpt-6.3-astra", "effort": "high" },
    "claude": { "model": "claude-opus-5-6", "effort": "high" },
    "agy": { "model": "gemini-4-neon" }
  },
  "aliases": { "astra": "gpt-6.3-astra", "opus": "claude-opus-5-6", "neon": "gemini-4-neon" }
}
```

Lazy-loaded only when needed—a broken `config.json` never blocks `stop`, `wait`, `read`, `list`, `quota`, or plain `send`.

## Permissions & Security

Default permission is `write` so reviewers can run `git`, tests, and reproductions while your prompt forbids edits. Boundaries differ by vendor:

| CLI | `write` (default) | `readonly` |
| --- | --- | --- |
| `codex` | `workspace-write` sandbox + `auto_review` (Windows requires `[windows] sandbox` in `~/.codex/config.toml`) | `read-only` sandbox (can still run non-mutating commands like `git diff`) |
| `agy` | `acp --dangerously-skip-permissions` (unrestricted local shell/files) | `acp` with all prompts denied (no shell; fails turn on any denied prompt; refuses auto-proceed settings/hooks) |
| `claude` | `--permission-mode auto` (MCP disabled; loads user + project settings/hooks) | `--permission-mode default --tools Read,Grep,Glob --setting-sources user` (no shell, skips project hooks) |

- **No credential storage or scraping**: invokes your installed CLIs over official protocols; never logs or transmits tokens/keys or pools accounts.
- **Private local files**: session logs live under `~/.sidelit/sessions/<id>/` (`0o700` dirs / `0o600` files on POSIX). See [`SECURITY.md`](SECURITY.md) for full trust boundaries and teardown guarantees.

## Windows WSL (`wsl.mjs`)

Forward commands into a WSL distro with clean Linux `PATH` and automatic Windows path translation:

```sh
node "<skill>/scripts/wsl.mjs" Ubuntu-24.04 start --agent codex --cwd "C:\repo" --prompt-file brief.md
```

## Common Use Cases

- **Call Codex, Claude Code, or Antigravity from any host agent**: unlike one-way plugins (e.g. Claude-only Codex wrappers), `sidelit` works symmetrically whether your primary workspace is **Antigravity (`agy`)**, **Claude Code / Claude Desktop**, or **Codex**.
- **Parallel cross-model blind code reviews**: launch two different model families on the same repo simultaneously, wait for both, and inspect independent findings with persistent multi-turn follow-ups (`send`) instead of one-shot shell diffs.
- **Zero-token quota & model inspection**: run `npx sidelit quota` or `npx sidelit models` to check remaining 5-hour/weekly windows and available reasoning efforts across local or WSL CLIs.

## When Not to Use `sidelit`

- **Single-model parallel work** or **trivial edits (<25 lines)**: your coordinator's built-in subagents are faster.
- **Headless CI / air-gapped hosts**: requires interactively signed-in local vendor CLIs.
- **Strict zero-trust environments**: `write` is not a uniform sandbox across vendors (see [`SECURITY.md`](SECURITY.md)); use `claude`/`agy` with `--permission readonly` or an isolated container/VM.

## Architecture & Development

One-way dependency layers enforced by `tools/check-deps.mjs` (`cli -> host -> protocol`), with all vendor wire code isolated under `sidelit/scripts/protocol/adapters/{codex,agy,claude}` (see [`sidelit/references/protocols.md`](sidelit/references/protocols.md) and [`AGENTS.md`](AGENTS.md)).

```sh
npm ci
npm run check   # typecheck, Biome lint/format, dependency layers, unit tests
npm run smoke   # drives real CLIs (spends quota)
```

## License

MIT. See [`LICENSE`](LICENSE).
