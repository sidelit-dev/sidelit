# Collaboration reference

Side-light angles, role and rebuttal templates, and vendor permission/sandbox limits. `<skill>` is the absolute path of the folder holding `SKILL.md`.

## 1. Orthogonal side-light angles

Effective cross-model review pairs distinct model lineages across complementary angles rather than asking two models the same vague question. Any 2 or 3 installed CLIs can cover these roles:

- **Subtraction / Architecture**: audit module boundaries, dependency direction, duplicate state, and over-engineering. Ask what can be deleted or unified rather than patched around.
- **Failure-Mode / State-Machine**: enumerate reentrant transitions, races, partial writes, stale locks, crash/recovery paths, and prove bugs with minimal reproductions or in-memory probes.
- **Implementation**: own the design within scope, deliver the simplest sound diff, and run self-tests before handoff.

*Empirical note (2026)*: in practice, different model families often show complementary tendencies—some excel at macro architectural subtraction and spotting unnecessary abstractions, others at exhaustive reentrant state-machine analysis and crisp in-memory probes, and others at high-throughput parallel edits. Treat these as evolving observations across model releases, not rigid rules: always choose distinct model lineages first, and assign angles explicitly in the brief.

## 2. Role templates

Give each partner a self-contained brief with the goal, relevant facts, scope, permissions, and absolute paths it needs. For code reviews and audits (especially untrusted code or external PRs), default to `--permission readonly` and pre-export the diff (`git diff` for uncommitted changes, or `git show`/`git diff <base>..<head>` for commit ranges) into a `.patch` file inside `--cwd` (or `--prompt-file`) so every lineage reviews identical code without write access (Claude and `agy` `readonly` also disable shell execution; Codex `readonly` enforces a read-only filesystem sandbox while still permitting non-mutating shell checks)—never drop Claude or `agy` down to a single-model review just because `readonly` lacks `git`/shell, and read-only `agy` needs explicit paths inside `--cwd`. Use `write` for a review only when the user explicitly wants live tests or reproductions in a trusted workspace. Keep your hypotheses and other reviewers' findings out of blind briefs.

### Implementation

```text
Deliver <observable outcome> for <user>. Preserve <rules and constraints>.
Start at <paths>. You own the design. Explain the module boundaries and
trade-offs, then implement the simplest sound solution within scope.
Check <success and failure conditions>. Report what changed, evidence
from self-tests, remaining risks and anything you could not verify.
```

### Independent business tests

```text
Use <user rules and public interfaces>. Write expected results independently.
Work without the implementation, existing tests or review findings. Choose your own examples.
Show when the action must succeed and when it must be blocked. Try a
different entry point or sequence. Check the resulting state and side
effects. Deliver focused cases, expected outcomes and coverage gaps.
```

### Independent quality review

```text
Review <diff and relevant callers> against <outcome and constraints>.
Do not edit files. Try to break the assumptions with a new scenario.
Check correctness, regressions, responsibility boundaries, dependency
direction and avoidable complexity. For each finding give severity,
file and line, trigger, impact and evidence. Separate defects from
preferences. State what you ran, what you only read and what remains untested.
```

For example, a checkout retry must create one charge while a new purchase must still succeed. Let the implementer choose how. The tester can simulate a lost response and check both orders. The reviewer can try concurrent submissions through another checkout entry point.

### Cold-start full audit vs. incremental verification

Keep **incremental verification** and **cold-start full audit** strictly separate:

- **Incremental verification** (`send` to an existing session or a small diff brief): checks whether a specific fix resolved a specific finding. Never treat a clean incremental verification as a milestone sign-off—earlier commits and untouched dead exports are invisible inside a small patch.
- **Cold-start full audit** (fresh sessions across distinct lineages before a milestone or release):
  1. **Zero anchoring or example priming**: never paste prior review scores, "all green" summaries, or `e.g. <file or pattern>` hints into the brief. State only the target scope, invariants, and observable checks.
  2. **Do not pre-exclude via Non-Goals in the brief**: list architectural invariants in the brief, and apply Non-Goals during triage after findings return—telling reviewers what to ignore up front recreates blind spots.
  3. **Use an isolated two-commit snapshot, not `git worktree`**: local planning directories (such as `.dev/`), commit narratives, and worktree links (`git worktree list` pointing back to the main checkout) can leak prior conclusions into a cold audit. When strict isolation matters, export `base` and `head` into a fresh temporary Git repo containing only two neutral commits (`base` and `head`) and point reviewers there (note: snapshots without `node_modules` cannot run full tests, so reproduce and verify findings back in the real workspace).
  4. **Anti-patch subtraction stop rule**: if a new round of defects lands on lines added by the previous round's fixes (check with `git blame`), stop stacking local patches and redesign state ownership instead. Stop auditing once a frozen cold-start audit yields zero new reproducible P0/P1 defects.

## 3. Rebuttal prompt

When a review finding cannot be settled by reading code or running a test, send one targeted rebuttal to the *other* reviewer's existing session (or a fresh session if there was only one; never back to whoever raised it):

```text
Another reviewer reported the finding below about <files with absolute paths>.
Judge their finding independently.

Finding: <file>:<line>: <finding verbatim>
Evidence: <evidence verbatim>
Execution so far: <command/output, or "Nothing could be run.">

Read the cited code. First line: one verdict from `real`, `not a defect`,
`taste`, `unsure`. Then at most 5 lines of reasons citing file:line.
```

## 4. Vendor permission & execution boundary matrix

The CLI flag defaults to `--permission write` unless configured otherwise in `~/.sidelit/config.json`, but **execution boundaries differ dramatically by vendor** (`doctor` reports each CLI's `writeBoundary`). For code reviews and untrusted repositories, prefer `--permission readonly` with a pre-exported `.patch` file; require explicit user intent before launching `agy` in `write` mode or running any `write` session against untrusted code.

| CLI | `writeBoundary` & `write` mode | `readonly` mode | Shell, tests & key quirks |
| --- | --- | --- | --- |
| `codex` | `workspace-sandbox`: `sandbox=workspace-write`, `approvalPolicy=on-request`, `approvalsReviewer=auto_review` (plugins, apps, MCP disabled) | `sandbox=read-only`, `approvalPolicy=never` | `write` runs full workspace edits, git, and tests inside the OS sandbox (on native Windows, requires `[windows] sandbox = "unelevated"` or `"elevated"` in `~/.codex/config.toml`; verified by `doctor` via `windowsSandbox/readiness`). `readonly` can run non-disk shell checks (`git diff`, `git log`, in-memory `node -e` probes) but cannot write files. `stalled` after 600 s. |
| `claude` | `auto-mode`: `--permission-mode auto` safety classifier (no OS filesystem sandbox by default; interactive/external-effect tools disallowed; `--strict-mcp-config`, fallback `--disallowedTools mcp__*`) | `--permission-mode default --tools Read,Grep,Glob --setting-sources user` | `write` runs full shell/edits and loads user + project `CLAUDE.md`, settings, hooks, and plugins. `readonly` passes `--setting-sources user` (skipping project `.claude/settings.json` hooks/settings; user `~/.claude` config still applies), has **no Bash/git/tests**, and reads nothing outside `--cwd` unless user-level CLI settings explicitly grant wider read paths. `stalled` after 600 s. |
| `agy` | `unrestricted`: `acp --dangerously-skip-permissions` (**unrestricted local shell and file access, no OS sandbox**; approves non-flagged `allow_once`, blocks `agy.security.warning` prompts; warns on workspace `.agents/{hooks.json,mcp_config.json}`) | `acp` (all permission requests denied; refuses auto-proceed `toolPermission` modes outside `request-review`/`strict`, non-`read_file` `permissions.allow` rules, and workspace `.agents/{hooks.json,mcp_config.json}`) | Verified on `agy 1.6.1`: `agy acp` does not expose `auto` mode on Windows and `--sandbox` without `--dangerously-skip-permissions` prompts interactively, so unattended `write` remains unrestricted—require explicit user intent before using `agy` in `write` mode. Host `~/.gemini/config/mcp_config.json` is loaded by `agy acp` in both modes (surfaced via warning). `readonly` has **no shell**, reads only explicit paths inside `--cwd` unless user-level CLI settings explicitly grant wider read paths, and **any denied tool prompt fails the turn with `Permission denied`** (including traversing `git worktree` junctions or symlinks pointing outside `--cwd`, such as a shared `node_modules`). `stalled` after 600 s (1800 s when `/swarm` or `invoke_subagent` is used). |

## 5. WSL peers (`scripts/wsl.mjs <distro>`)

Cite repository files relative to `--cwd`; write paths outside the repo as `/mnt/<drive>/...` (or paste excerpts into the brief). Generate review diffs on Windows and never point WSL peers at Windows-created `git worktree` checkouts (their `.git` file points to Windows paths). For heavy write/build tasks, clone into the Linux home directory and push a branch back instead of building or installing `node_modules` over `/mnt/`. Use WSL peers only when explicitly requested for separate OS tasks, never for automated quota failover.
