# sidelit

**An Agent Skill for cross-model code review and delegation through the coding CLIs you already use.**

Install `sidelit` into your primary AI coding agent (**Claude Code / Claude Desktop**, **Codex**, **Antigravity (`agy`)**, etc.) and stay inside that **one** agent interface. When you have multiple CLI subscriptions, your primary agent coordinates your other signed-in CLIs in the background—no window switching, no manual copy-paste, and most importantly, **higher engineering quality without relying on a single model**.

Five lights from the same angle can miss the same scratch.
Move one to the side.

- **One workspace, multiple model families**: keep working in your favorite coding agent while bringing independent model lineages onto the same repo for blind reviews, second opinions, and parallel investigations.
- **Zero runtime dependencies**: runs directly on Node.js 24.3+ built-ins under `sidelit/`.
- **Native wire protocols & persistent resumable threads**: drives `codex app-server`, `agy acp`, and Claude Code `stream-json` through per-session background workers that survive the launching command and resume via native session/thread IDs.
- **Uses existing official CLI sign-ins in place**: delegates through your own signed-in `codex`, `agy`, and `claude` CLIs—no separate API-key proxy, no credential scraping, and no PTY screen scraping.

## See It in Action

Ask your coordinating agent in plain language (any two distinct model lineages can cover or swap these angles):

> "Sidelight this session-cleanup PR: run a blind review with Codex on failure modes and state races, and Claude on architecture and subtraction."

The coordinator starts both peers in parallel with the same brief, waits until both finish, and reads each report independently:

```text
$ node "<skill>/scripts/sidelit.mjs" start --agent codex --cwd /repo --title "[sidelit] Failure-mode review" --prompt-file brief.md
id=codex-9a4e1c20 agent=codex model=gpt-6.3-astra effort=high permission=write cwd=/repo title="[sidelit] Failure-mode review" nativeId=0196... status=running
next: Tell the user "[sidelit] Failure-mode review" is dispatched (codex / gpt-6.3-astra, effort=high, write, codex-9a4e1c20), then run node "<skill>/scripts/sidelit.mjs" wait codex-9a4e1c20

$ node "<skill>/scripts/sidelit.mjs" start --agent claude --cwd /repo --title "[sidelit] Architecture review" --prompt-file brief.md
id=claude-7f3b8d12 agent=claude model=claude-opus-5-6 permission=write cwd=/repo title="[sidelit] Architecture review" nativeId=9b12... status=running
next: Tell the user "[sidelit] Architecture review" is dispatched (claude / claude-opus-5-6, write, claude-7f3b8d12), then run node "<skill>/scripts/sidelit.mjs" wait claude-7f3b8d12

$ node "<skill>/scripts/sidelit.mjs" wait codex-9a4e1c20 claude-7f3b8d12 --timeout 120
id=codex-9a4e1c20 agent=codex title="[sidelit] Failure-mode review" permission=write status=idle lastTurn.n=1 lastTurn.outcome=done
id=claude-7f3b8d12 agent=claude title="[sidelit] Architecture review" permission=write status=idle lastTurn.n=1 lastTurn.outcome=done
elapsedSec=47 ready=codex-9a4e1c20,claude-7f3b8d12
next: node "<skill>/scripts/sidelit.mjs" read codex-9a4e1c20, then node "<skill>/scripts/sidelit.mjs" read claude-7f3b8d12

$ node "<skill>/scripts/sidelit.mjs" read codex-9a4e1c20
id=codex-9a4e1c20 agent=codex title="[sidelit] Failure-mode review" permission=write status=idle lastTurn.n=1 lastTurn.outcome=done model=gpt-6.3-astra effort=high nativeId=0196... lastTurn.tools=6 lastTurn.usage.inputTokens=41280 lastTurn.usage.outputTokens=1490
reply codex-9a4e1c20 turn=1 chars=2840 shown=2840 file=/home/you/.sidelit/sessions/codex-9a4e1c20/reply-1.md:
  ...
```

What combining two orthogonal passes looks like in practice:

- The **failure-mode pass** proves a race between `send` acquiring `sessions/<id>/launch.lock` and `clean` deleting `sessions/<id>/`—recreating a ghost directory with no `meta.json`.
- A naive single-model patch stacks retries, post-delete checks, and defensive snapshots inside `clean`.
- The **subtraction pass** points out the root cause: the lock lives inside the directory being deleted. Moving the lock outside (`sessions/<id>.launch.lock`) eliminates the race completely with *less* code and fewer branches.

## Prerequisites & Install

### Prerequisites

- **Node.js 24.3+** (`node --version`).
- **At least two signed-in CLIs on `PATH`** among `codex` (`>= 0.148`, `codex login`), `agy` (`>= 1.5.15`, `>= 1.5.22` for `quota`, interactive sign-in), and `claude` (`>= 2.1.220`, `/login`).
- **Quota note**: each peer turn runs on your own CLI and consumes your own plan or API quota on that vendor. Check live remaining quota windows without spending tokens via `sidelit.mjs quota`.

### Install

Pick **one** install method so your coordinator does not load `sidelit` twice (official repository: `https://github.com/sidelit-dev/sidelit`):

1. **Skills CLI** (cross-agent):
   ```sh
   npx skills add sidelit-dev/sidelit
   ```
2. **Claude Code plugin marketplace**:
   ```text
   /plugin marketplace add sidelit-dev/sidelit
   /plugin install sidelit@sidelit
   ```
3. **Offline local copy** (from a cloned repo; copies into `~/.claude/skills/sidelit` and/or `~/.agents/skills/sidelit`, keeping one backup of any replaced copy):
   ```sh
   node tools/install.mjs
   # options: --to <dir> (repeatable), --uninstall, --replace-git, --help
   ```

Verify CLIs, sign-in status, config, and sandbox access using the installed `<skill>` path, then restart your coordinator to load the skill:

```sh
node "<skill>/scripts/sidelit.mjs" doctor
```

## Commands & `~/.sidelit/config.json`

Every command prints `name=value` lines plus a `next:` hint, or a single JSON line with `--json`.

| Command | Usage | Purpose |
| --- | --- | --- |
| `start` | `start --agent <codex\|agy\|claude> [--permission write\|readonly] [--model <m>] [--effort <e>] [--cwd <dir>] [--add-dir <dir>]... [--title <t>] [--resume <nativeId>] <prompt>` | Start a sub-session (`<prompt>` is `--prompt <text>`, `--prompt-file <path>`, or `--prompt -`) |
| `send` | `send <id> [--model <m>] [--effort <e>] <prompt>` | Send the next turn once `idle` (relaunches worker and resumes if needed) |
| `wait` | `wait [<id>...] [--any] [--timeout <seconds>]` | Wait until sessions are `idle` or newly `stalled` (default `50` s, max `3600` s) |
| `read` | `read <id> [--full] [--events [--since <seq>]]` | Read status, notices, live `thinking`/`preview` while `running`, or the completed turn's reply (prints up to 32,000 chars inline and reports the absolute `reply-<n>.md` path; up to 200,000 chars stored per turn) |
| `stop` | `stop <id>...` | Cancel active turn, terminate the process group and enumerable descendants at teardown time, and report `cleanup=confirmed\|unconfirmed` when closing a live worker (verifies `taskkill /T /F` exit `0` plus root-process exit on Windows, and process-group + enumerable descendant exit on POSIX; processes that escaped the observable parent-child tree cannot be guaranteed) |
| `list` | `list [--all] [--limit <n>]` | List coordinator's sessions (or all with `--all`; default `20`) |
| `quota` | `quota [<agent>...]` | Probe live rate-limit windows and credits without spending tokens |
| `models` | `models [<agent>...]` | List each CLI's models and effort levels (`--json`) without spending tokens |
| `clean` | `clean [--days <n>] [--dry-run]` | Prune old idle sessions (default `30` days; skips active, busy, unconfirmed with a live leftover PID, and invalid) |
| `doctor` | `doctor` | Check Node, `config.json`, CLI versions/sign-in, network sandbox, sessions dir, and leftover PIDs |
| `version` | `version` (`--version` / `-v`) | Print `sidelit` version |
| `help` | `help` (`--help` / `-h`, `<cmd> --help`) | Print command usage and any active `config.json` defaults/aliases |

### Zero-config defaults & optional `~/.sidelit/config.json`

With no config file, `sidelit` omits `--model` and `--effort` so every CLI honors its own native defaults; explicit `--model` values trim surrounding whitespace and resolve any single-hop case-insensitive alias from `~/.sidelit/config.json` before passing the model string straight through to the CLI, while `--effort` is trimmed and lowercased. To pin personal defaults or short aliases, create `~/.sidelit/config.json` (or `$SIDELIT_HOME/config.json`):

```json
{
  "permission": "write",
  "defaults": {
    "codex": { "model": "gpt-6.3-astra", "effort": "high" },
    "claude": { "model": "claude-opus-5-6", "effort": "high" },
    "agy": { "model": "gemini-4-neon" }
  },
  "aliases": {
    "astra": "gpt-6.3-astra",
    "opus": "claude-opus-5-6",
    "neon": "gemini-4-neon"
  }
}
```

`config.json` is lazy-loaded only by `start`, `send` with `--model`/`--effort`, `help`, and `doctor`—a syntax error in `config.json` never blocks `stop`, `wait`, `read`, `list`, `quota`, or plain `send`.

### Zero-token live quota probes

```sh
node "<skill>/scripts/sidelit.mjs" quota
```

Queries live rate-limit windows and credit balances directly from each CLI without starting a turn or spending tokens (`codex app-server` `account/rateLimits/read` on Codex >= 0.148, `agy usage --output-format json` on `agy >= 1.5.22`, `claude` control `get_usage`). Pass agent names (e.g., `quota codex claude`) to probe a subset.

## Permissions, Accounts, and Local Data

Default permission is `write` (each vendor's non-interactive write mode; boundaries differ by CLI—see below and [`SECURITY.md`](SECURITY.md)), allowing reviewers to run `git`, tests, and reproductions while your brief forbids file edits. Pass `--permission readonly` only when you want a read-only lock and accept the per-CLI limits below:

| CLI | `write` (default) | `readonly` | Notes |
| --- | --- | --- | --- |
| `codex` | `workspace-write` sandbox + `on-request` + `auto_review` | `read-only` sandbox + `never` approval | Plugins, apps, and MCP disabled. `readonly` can still run non-disk checks (`git diff`, `node -e`). On native Windows, default `write` sessions require `[windows] sandbox = "unelevated"` (or `"elevated"`) in `~/.codex/config.toml`. |
| `agy` | `acp --dangerously-skip-permissions` (unrestricted local shell/file access except security warnings; warns on workspace `.agents/{hooks.json,mcp_config.json}`) | `acp` (all permission requests denied; refuses auto-proceed `toolPermission` modes, non-`read_file` `permissions.allow` rules, and workspace `.agents/{hooks.json,mcp_config.json}`) | Host `~/.gemini/config/mcp_config.json` is loaded by `agy acp` in both modes (surfaced via warning). `readonly` has no shell, reads only explicit paths inside `--cwd` unless user-level CLI settings explicitly grant wider read paths, and **fails the turn with `Permission denied` on any denied tool prompt** (including traversing `git worktree` junctions or symlinks pointing outside `--cwd`, such as a shared `node_modules`). |
| `claude` | `--permission-mode auto` (interactive/external tools disallowed; MCP disabled) | `--permission-mode default --tools Read,Grep,Glob --setting-sources user` | `write` loads user + project `CLAUDE.md`, settings, hooks, and plugins. `readonly` passes `--setting-sources user` (skipping project `.claude/settings.json` hooks/settings; user `~/.claude` config still applies), has no Bash/git/tests, and reads nothing outside `--cwd` unless user-level CLI settings explicitly grant wider read paths. |

**Account and local-data guarantees**:

- **No credential storage or scraping**: `sidelit` invokes your installed CLIs directly over their official protocols—it never stores, logs, or transmits vendor OAuth tokens or API keys, or performs automated cross-account pooling/failover.
- **Private local storage**: prompts, tool events, metadata (`v: 4`), and replies are stored as plaintext files under `~/.sidelit/sessions/<id>/` (override with `SIDELIT_HOME`), created with POSIX `0o700` directories and `0o600` files (see [`SECURITY.md`](SECURITY.md)).
- **Safe retention**: run `node "<skill>/scripts/sidelit.mjs" clean --dry-run` to preview, then `clean [--days <n>]` to remove old idle sessions safely.

## Windows & WSL (`wsl.mjs`)

On Windows, `scripts/wsl.mjs` forwards commands into a named WSL distro with a clean Linux `PATH` (stripping `/mnt/*` Windows shim crossover) while accepting normal Windows `--cwd` and `--prompt-file` paths:

```sh
node "<skill>/scripts/wsl.mjs" Ubuntu-24.04 start --agent codex --cwd "C:\repo" --prompt-file brief.md
```

`wsl.mjs` exports `SIDELIT_KEEP_ALIVE=1` (holding the WSL session open while a newly launched worker runs) and `SIDELIT_COMMAND` (so `next:` hints self-route through `wsl.mjs`). Cite repo paths relative to `--cwd`, avoid Windows-created `git worktree` checkouts inside WSL, and use WSL only for separate OS-specific tasks—never for automated quota failover.

## When Not to Use `sidelit`

- **Single-model parallel work**: if you do not need an independent model lineage, your coordinator's built-in subagents are faster and lighter.
- **Trivial changes**: edits under ~25 lines with obvious verification rarely justify a cross-model round trip.
- **Headless CI or air-gapped hosts**: `sidelit` relies on locally installed, interactively signed-in vendor CLIs with network access to their backends.
- **Strict zero-trust sandboxes**: `write` is not a uniform filesystem sandbox across vendors (see [`SECURITY.md`](SECURITY.md)); if your policy forbids any automated local command execution, restrict to `claude` or `agy` with `--permission readonly` (Codex `readonly` still executes commands inside its read-only sandbox) or run inside an isolated container/VM.

## Architecture & Extensibility

Everything under `sidelit/` is installed as-is on users' machines. `tools/check-deps.mjs` statically enforces one-way dependencies (`cli -> host -> protocol`), file headers, and a strict vendor boundary so vendor wire protocols and whole-word vendor names live only in `protocol/adapters/`, `protocol/index.ts`, and `host/config.ts` (while `protocol/spawn.ts` and `host/coordinator.ts` recognize parent-session environment markers):

```text
sidelit/scripts/
  sidelit.mjs     Node.js 24.3+ entry point    cli/  ->  host/  ->  protocol/
  wsl.mjs         Windows -> WSL wrapper       parse     worker     spawn, rpc, frames
  cli/            args, watch, output          wait      store      adapters/{codex,agy,claude}
  host/           worker, store, config, clean read      control    (only place with vendor wire code)
  protocol/       spawn, framing, adapters     format    doctor
```

Adding a new CLI adapter requires implementing `Agent`/`Session` under `sidelit/scripts/protocol/adapters/` and registering it in `protocol/index.ts`, `host/config.ts`, and `tools/check-deps.mjs`. See [`sidelit/references/protocols.md`](sidelit/references/protocols.md) for wire protocols and on-disk formats.

## Development

```sh
npm ci
npm run check      # typecheck, Biome lint/format, dependency direction, unit tests
npm run smoke      # drives real CLIs (spends quota)
```

`tools/record.mjs` re-records protocol replay fixtures after a vendor CLI upgrade. See [`AGENTS.md`](AGENTS.md) for repository conventions.

## License

MIT. See [`LICENSE`](LICENSE).
