# Collaboration reference

Task contracts, orthogonal side-light angles, bounded convergence, architecture ratcheting, and vendor execution boundaries. `<skill>` is the absolute path of the folder holding `SKILL.md`.

## 1. Premise check, task contract & orthogonal angles

Before substantive or risky work, inspect real usage/cost magnitude, remaining useful lifespan, and existing capabilities that may already satisfy the goal. Record a temporary 5-line contract in local task state (delete when done; lasting rules become tests or checks):

```text
Problem:   observable outcome and measured evidence of need
Lifespan:  relevant horizon or scheduled replacement of the affected code
Solution:  smallest sufficient option, including reusing what exists or doing nothing
Must-hold: 3-7 behavioral or structural invariants and how each will be verified
Not-doing: explicit scope exclusions
```

Proceed autonomously unless (1) the change alters an unagreed public contract, stored data schema, external dependency, or money/security invariant, (2) measured evidence shows a cheaper existing option suffices or the target code is being replaced, or (3) multi-phase work hinges on an unverifiable premise. Whoever writes a change must never unilaterally loosen the task contract, tests, or architecture checks judging it.

Effective cross-model collaboration pairs distinct model lineages across complementary functions:

- **Subtraction / Ownership**: audit necessity, module boundaries, dependency direction, and single authoritative ownership of each state, decision, and side effect. Ask what can be deleted or unified rather than patched around.
- **Counterexample / Failure-Mode**: find reachable sequences (reentrancy, races, retries, partial writes, stale locks, crash/recovery, host environment) that break a `Must-hold` rule or cause material failure—separating diagnosis from fix prescription so reviewers do not anchor defensive patch bloat.
- **Implementation**: own the design within the contract, deliver the simplest sound diff, and run self-tests before handoff.

*Empirical note (2026)*: different model families often show complementary tendencies—some excel at macro architectural subtraction, severity triage, and host-environment realism, others at multi-step state-machine/concurrency counterexamples and in-memory probes, and others at high-throughput parallel edits. Treat these as evolving observations across releases rather than hardcoded brand bindings: choose distinct lineages first, and assign explicit angles in task briefs.

## 2. Role templates

Give each partner a self-contained brief with the goal, relevant facts, scope, permissions, and absolute paths it needs. For code reviews and audits (especially untrusted code or external PRs), default to `--permission readonly` and pre-export the diff (`git diff` for uncommitted changes, or `git show`/`git diff <base>..<head>` for commit ranges) into a `.patch` file inside `--cwd` (or `--prompt-file`) so every lineage reviews identical code without write access (Claude and `agy` `readonly` also disable shell execution; Codex `readonly` enforces a read-only filesystem sandbox while still permitting non-mutating shell checks)—never drop Claude or `agy` down to a single-model review just because `readonly` lacks `git`/shell, and read-only `agy` needs explicit paths inside `--cwd`. Use `write` for a review only when the user explicitly wants live tests or reproductions in a trusted workspace. Keep your hypotheses and other reviewers' findings out of blind briefs.

### Premise challenge (high-uncertainty or multi-phase requests)

```text
Inspect <raw user objective and paths>. Do not edit files.
Check actual magnitude/cost, existing capabilities, cost of inaction,
and remaining lifespan of the affected code. Find the smallest sufficient
solution, including reusing an existing interface or making no code change.
Name the assumption most likely to invalidate this work, with evidence.
```

### Implementation

```text
Deliver <observable outcome> within <5-line contract>.
Start at <paths>. You own the design. Give each affected state, decision,
and side effect one authoritative owner, then implement the simplest sound
solution without weakening existing tests or architecture checks.
Report what changed, verification output, and anything you could not run.
```

### Independent business tests

```text
Use <user rules, 5-line contract, and public interfaces>. Write expected
results independently without reading the implementation or review findings.
Choose your own examples. Show when the action must succeed and when it must
be blocked across alternative entry points, retries, or sequences. Check
resulting state and side effects. Deliver focused cases and coverage gaps.
```

### Paired task reviews (Subtraction vs. Counterexample)

Send both distinct lineages the same diff and 5-line contract, with complementary questions:

```text
Subtraction & ownership: Review <diff and callers> against <contract>.
Do not edit files. What can be deleted or unified? Does every state,
decision, and side effect have a single authoritative owner? For every new
flag, enum value, retry, lock, or forwarding wrapper, name what it replaces
or the distinct responsibility requiring it. Demonstrate any simpler design.
State what you ran and what you only read.
```

```text
Counterexample: Review <diff and callers> against <contract>.
Do not edit files. Give a reachable step sequence that breaks a Must-hold
rule, or causes data loss, wrong money/accounting, a security hole, a
regression, or failure to install/start/run in a supported environment.
For each finding give trigger, broken rule, evidence/reproducer, and cause
(which state is wrong and where it is written). Report counterexamples only—
do not propose implementation fixes. State what you ran and what you only read.
```

For example, a checkout retry must create one charge while a new purchase must still succeed. Let the implementer choose how, the tester simulate a lost response across orders, the subtraction reviewer check whether duplicate status flags can collapse into one ledger transition, and the counterexample reviewer try concurrent submissions across another entry point.

### Cold-start milestone audit & bounded 4-round convergence

Keep **task/incremental reviews** and **cold-start milestone audits** strictly separate:

- **Cold-start milestone audit** (one pass across distinct lineages on a frozen candidate before a release or milestone):
  1. **Identical neutral briefs, zero priming**: replace the paired task questions and 5-line `Not-doing` exclusions with one identical neutral brief stating only target scope, core invariants, supported environments, and observable checks—never paste prior scores, "all green" summaries, or `e.g. <file>` hints.
  2. **Isolated two-commit snapshot, not `git worktree`**: local planning directories (`.dev/`), commit narratives, and `git worktree list` links can leak prior conclusions. When strict isolation matters, export `base` and `head` into a fresh temporary Git repo with two neutral commits and point reviewers there, then reproduce findings back in the real workspace.
- **Evidence-gated blockers & 4-round ceiling**:
  1. **Blocker definition**: a finding blocks only if it breaks a `Must-hold` rule or enforced architecture boundary, or causes data loss, wrong money/accounting, a security hole, a regression, or an environment startup/install failure, **and** is reachable from a real entry point with a failing reproduction (or a cross-lineage-confirmed `file:line` trace for non-deterministic races). Ignore reviewer-assigned severity labels and model vote counts; record non-blocking findings as todos or close them.
  2. **Bounded 4-round loop** (4 is a hard ceiling, never a target; never reset the count by opening new sessions):
     - **Round 1**: discovery review -> turn all confirmed blockers into failing behavioral tests where feasible, then fix them in **one** batch.
     - **Round 2**: targeted verification of the repair batch and affected paths. If clean, accept and stop.
     - **Anti-patch redesign (Rounds 3–4)**: if a blocker lands on the repair itself (`git blame`), the same invariant needs a second patch, or a fix adds ungrounded flags/wrappers, **do not stack another patch**—keep the new regression tests, revert the repair batch, redesign state ownership once (Round 3 review, Round 4 verification). If a blocker remains after Round 4, stop and escalate to the user with confirmed facts, two options, and a recommendation.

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

## 6. Universal architecture ratchet (`arch.json` + identity baseline)

Prose boundary rules decay during deep bug fixes unless backed by an executable check inside the repository's normal verification command. Where compiler project references or database role permissions cannot express a boundary on Day 1—especially in large legacy codebases—carve out 2–3 high-value modules plus a `Legacy` catch-all (`"path": ""`), match language imports (and direct SQL table queries where data coupling matters), and ratchet **exact violation identities** (`edge\tsource_file\ttarget`) in `arch-baseline.txt` so new crossings fail immediately, fixed crossings must be deleted, and any edit to `arch.json`, `tools/arch-check.mjs`, or added baseline entries fails against `<base>` (e.g., `node tools/arch-check.mjs main`) without human approval:

```json
{
  "files": "\\.(cs|sql|ts|py|cpp|h)$",
  "imports": [
    "^\\s*(?:global\\s+)?using\\s+(?:static\\s+|\\w+\\s*=\\s*)?([\\w.]+)",
    "\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(\\w+\\.\\w+)",
    "(?:from|import)\\s+['\"]([^'\"]+)['\"]"
  ],
  "modules": {
    "Ledger": { "path": "src/ledger/", "names": ["App.Ledger", "ledger"] },
    "Settlement": { "path": "src/settlement/", "names": ["App.Settlement", "settlement"] },
    "Legacy": { "path": "", "names": ["App"] }
  },
  "allow": { "Ledger": [], "Settlement": ["Ledger"], "Legacy": ["Ledger", "Settlement"] }
}
```

```js
// tools/arch-check.mjs — --init writes arch-baseline.txt; passing <base> also rejects unauthorized loosening.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const arg = process.argv[2]
const BASELINE = 'arch-baseline.txt'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 })
const lines = (text) => text.split(/\r?\n/).filter(Boolean)
const arch = JSON.parse(fs.readFileSync('arch.json', 'utf8'))
const problems = []

// Replace scan() when a compiler, AST, or build-target dependency graph is available.
function scan() {
  const modules = Object.entries(arch.modules)
  const pick = (hits) => hits.sort((a, b) => b[1] - a[1])[0]?.[0]
  const byPath = (p) => pick(modules.filter(([, m]) => p.startsWith(m.path)).map(([id, m]) => [id, m.path.length]))
  const byName = (s) =>
    pick(modules.flatMap(([id, m]) =>
      (m.names ?? []).filter((n) => s === n || (s.startsWith(n) && !/\w/.test(s[n.length] ?? ''))).map((n) => [id, n.length])))
  const found = new Set()
  for (const file of git('ls-files', '-coz', '--exclude-standard').split('\0')) {
    if (!file || !new RegExp(arch.files).test(file) || !fs.existsSync(file)) continue
    const from = byPath(file)
    if (!from) { problems.push(`${file}: belongs to no module`); continue }
    const source = fs.readFileSync(file, 'utf8')
    for (const pattern of arch.imports)
      for (const match of source.matchAll(new RegExp(pattern, 'gm'))) {
        const spec = match.slice(1).find(Boolean)
        if (!spec) continue
        const rel = /^\.\.?(\/|$)/.test(spec)
        const target = rel ? path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)) : spec
        const to = rel ? byPath(`${target}/`) : byName(spec)
        if (to && to !== from && !(arch.allow[from] ?? []).includes(to))
          found.add(`${from} -> ${to}\t${file}\t${target}`)
      }
  }
  return found
}

const found = scan()
if (arg === '--init') fs.writeFileSync(BASELINE, [...found].sort().map((v) => `${v}\n`).join(''))
const baseline = new Set(fs.existsSync(BASELINE) ? lines(fs.readFileSync(BASELINE, 'utf8')) : [])
for (const v of found) if (!baseline.has(v)) problems.push(`NEW ${v}: move the code; do not edit ${BASELINE}`)
for (const v of baseline) if (!found.has(v)) problems.push(`FIXED ${v}: delete this line from ${BASELINE}`)

const reach = (id, seen = new Set()) => {
  for (const next of arch.allow[id] ?? []) if (!seen.has(next)) reach(next, seen.add(next))
  return seen
}
for (const id of Object.keys(arch.allow)) if (reach(id).has(id)) problems.push(`allow: ${id} is in a cycle`)

if (arg && arg !== '--init') {
  const renames = git('diff', '-M', '--diff-filter=R', '--name-status', '-z', arg).split('\0')
  const moved = new Map()
  for (let i = 0; i + 2 < renames.length; i += 3) moved.set(renames[i + 1], renames[i + 2])
  const baseText = git('ls-tree', arg, BASELINE).trim() ? git('show', `${arg}:${BASELINE}`) : ''
  const before = new Set(lines(baseText).map((line) => {
    const [edge, file, target] = line.split('\t')
    return [edge, moved.get(file) ?? file, target].join('\t')
  }))
  for (const v of baseline) if (!before.has(v)) problems.push(`LOOSENED ${v}: needs human approval`)
  for (const f of lines(git('diff', '--name-only', arg, '--', 'arch.json', 'tools/arch-check.mjs')))
    problems.push(`CHANGED ${f}: needs human approval`)
}

for (const p of problems) console.error(p)
process.exit(problems.length ? 1 : 0)
```
