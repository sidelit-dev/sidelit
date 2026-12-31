# Working in this repository

`sidelit` lets one coding agent, the coordinator, run other vendors' local CLI agents (Codex, Antigravity, Claude Code) as sub-sessions through their native protocols for independent cross-model reviews, discussions, and delegated tasks. `sidelit/` is the standalone skill tree copied into user skill folders (while the published npm package also bundles precompiled `dist/` and `tools/install.mjs`).

## Before you finish

`npm run check` must pass: type check, lint and format, dependency direction, tests. `npm run format` fixes formatting. Quote the last lines of its output when you report.

## Layout

```text
sidelit/          the skill, installed as is
  SKILL.md            what the coordinator reads
  references/         what the coordinator reads on demand
  scripts/
    sidelit.mjs          command-line entry
    cli/              parses commands, prints results
    host/             one background worker per session; session files; defaults
    protocol/         vendor CLIs and their wire protocols
test/                 mirrors sidelit/scripts/; smoke/ drives real CLIs
tools/                check-deps, installer, protocol recorder
```

## Design

- First principles: solve only real constraints and core needs with the simplest direct design.
- One-way dependencies: `cli` → `host` → `protocol`. `tools/check-deps.mjs` enforces every allowed import, vendor boundary, and file header.
- Vendor specifics live in `sidelit/scripts/protocol/adapters/`. In code, vendor tokens (`codex`, `agy`, `antigravity`, `claude`, `gemini`, including underscore-joined identifiers such as `CODEX_THREAD_ID`) appear only there, in `protocol/index.ts` (single `vendors` registry and coordinator env detection), `protocol/spawn.ts` (parent env-marker sanitization), `host/config.ts` (vendor CLI aliases), and standalone `wsl.mjs`.
- `protocol/` knows nothing about sessions, CLI arguments, or this skill; it imports only `node:` built-ins and its own files. `protocol/types.ts` is the contract between layers.
- No runtime dependencies: only `node:` built-ins under `sidelit/`.
- Only promise what the code observes or enforces (`cleanup=confirmed` only when the attached process tree is proven gone).

## Code

- Direct, readable, short. Prefer early returns and flat control flow; no speculative abstractions or dead code.
- Validate at system boundaries only (CLI args, control HTTP, vendor CLI wire output, disk files); internal code trusts internal code.
- Every file starts with a `//` header comment stating its responsibility. Comments explain *why*, never *what*.
- TypeScript runs directly on Node.js 24.3+ (erasable syntax only: no enums, namespaces, parameter properties, or decorators; `import type` for types; relative imports end in `.ts`).
- English for code, identifiers, comments, CLI text, and commit messages.

## Tests

- Few and pointed: each test guards one real user-facing rule.
- `test/` mirrors `sidelit/scripts/` and runs with `node --test`: no real CLIs, no external network traffic (beyond the local 300 ms TEST-NET-1 EACCES sandbox probe), isolated via `SIDELIT_HOME` and temporary home dirs.
- Real CLI smoke tests live in `test/smoke/` and run only via `npm run smoke` when explicitly requested.
- Keep tests written from the contract rather than mirroring internal implementation details.
- On Windows, running tests inside an outer process-kill sandbox (such as Codex's `workspace-write` sandbox blocking `taskkill.exe`) can prevent child teardown—run `npm run check` outside outer process-kill sandboxes.

## Commits

- One commit per task: imperative English subject under 72 characters, concise body explaining why, no `Co-Authored-By` trailers. Never push.
- Never commit `.dev/`, `node_modules/`, scratch files, or logs.
