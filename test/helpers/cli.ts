// Shared test helpers for isolated SIDELIT_HOME teardown, CLI subprocess execution, and JSON assertions.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isPidAlive } from '../../sidelit/scripts/host/store.ts'

export const REPO_ROOT = join(import.meta.dirname, '..', '..')
export const SIDELIT_BIN = join(REPO_ROOT, 'sidelit', 'scripts', 'sidelit.mjs')
export const WSL_BIN = join(REPO_ROOT, 'sidelit', 'scripts', 'wsl.mjs')

const STRIPPED_ENV = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
  'WSLENV',
])

export const inheritedEnv: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !STRIPPED_ENV.has(entry[0].toUpperCase()) &&
      !entry[0].toUpperCase().startsWith('SIDELIT_'),
  ),
)

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  out: string[]
  err: string[]
}

export interface JsonOk<T = Record<string, unknown>> {
  ok: true
  result: T
}

export interface JsonErr {
  ok: false
  error: { code: string; message: string; next: string; id?: string }
}

export interface RunCliOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  script?: string
  stdin?: string
  track?: Set<ChildProcess>
}

export interface IsolatedHome {
  home: string
  sessions: string
  onCleanup(fn: () => unknown | Promise<unknown>): void
}

interface HomeEntry {
  home: string
  cleanups: (() => unknown | Promise<unknown>)[]
}

interface HomeScope {
  savedHome: string | undefined
  entries: HomeEntry[]
}

const homeScopes = new WeakMap<TestContext, HomeScope>()

export function lines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
}

export async function rmWithRetry(dir: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (i === 19 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')) throw err
      await delay(50)
    }
  }
}

/**
 * Creates an isolated SIDELIT_HOME for a test and tears it down in LIFO order.
 * Registering session handles or locks via onCleanup() ensures they run while SIDELIT_HOME
 * still points at this temp directory, avoiding node:test's FIFO t.after ordering trap.
 */
export function isolatedHome(t: TestContext, prefix = 'sidelit-test-'): IsolatedHome {
  let scope = homeScopes.get(t)
  if (!scope) {
    scope = { savedHome: process.env.SIDELIT_HOME, entries: [] }
    homeScopes.set(t, scope)
    const activeScope = scope
    t.after(async () => {
      let firstError: unknown
      try {
        while (activeScope.entries.length > 0) {
          const entry = activeScope.entries.pop() as HomeEntry
          process.env.SIDELIT_HOME = entry.home
          while (entry.cleanups.length > 0) {
            try {
              await (entry.cleanups.pop() as () => unknown | Promise<unknown>)()
            } catch (err) {
              firstError ??= err
            }
          }
          try {
            await rmWithRetry(entry.home)
          } catch (err) {
            firstError ??= err
          }
        }
      } finally {
        if (activeScope.savedHome === undefined) delete process.env.SIDELIT_HOME
        else process.env.SIDELIT_HOME = activeScope.savedHome
      }
      if (firstError !== undefined) throw firstError
    })
  }

  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), prefix)))
  process.env.SIDELIT_HOME = home
  const entry: HomeEntry = { home, cleanups: [] }
  scope.entries.push(entry)
  return {
    home,
    sessions: join(home, 'sessions'),
    onCleanup(fn) {
      entry.cleanups.push(fn)
    },
  }
}

export function buildEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = { ...inheritedEnv }
  for (const [key, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === key.toUpperCase()) delete env[existing]
    }
    if (value !== undefined) env[key] = value
  }
  return env
}

export function runCli(args: string[], options: RunCliOptions = {}): Promise<RunResult> {
  const child = spawn(process.execPath, [options.script ?? SIDELIT_BIN, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: buildEnv(options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  options.track?.add(child)
  if (options.stdin !== undefined) child.stdin.end(options.stdin, 'utf8')
  else child.stdin.end()

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 30_000)
  return new Promise<RunResult>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, out: lines(stdout), err: lines(stderr) })
    })
  })
}

export function expectOk(res: RunResult, options: { allowStderr?: boolean } = {}): string[] {
  assert.equal(res.code, 0, `exit ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  if (!options.allowStderr) assert.equal(res.stderr, '', `unexpected stderr:\n${res.stderr}`)
  assert.match(res.out.at(-1) ?? '', /^next: /, `stdout does not end with next:\n${res.stdout}`)
  return res.out
}

export function expectErr(res: RunResult, code: string): string {
  const last = res.err.at(-1) ?? ''
  assert.equal(res.code, 1, `exit ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  assert.match(last, new RegExp(`^error: ${code}: \\S`), `stderr:\n${res.stderr}`)
  assert.match(res.out.at(-1) ?? '', /^next: /, `stdout does not end with next:\n${res.stdout}`)
  return last
}

export function expectJsonOk<T = Record<string, unknown>>(res: RunResult, label?: unknown): JsonOk<T> {
  const suffix = label === undefined ? '' : ` for ${JSON.stringify(label)}`
  assert.equal(res.code, 0, `expected exit 0${suffix}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  assert.equal(res.stderr, '', `stderr must be empty in --json mode${suffix}`)
  assert.equal(res.out.length, 1, `expected one JSON line${suffix}:\n${res.stdout}`)
  const parsed = JSON.parse(res.stdout) as JsonOk<T>
  assert.equal(parsed.ok, true)
  return parsed
}

export function expectJsonErr(res: RunResult, label?: unknown): JsonErr {
  const suffix = label === undefined ? '' : ` for ${JSON.stringify(label)}`
  assert.equal(res.code, 1, `expected exit 1${suffix}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  assert.equal(res.stderr, '', `stderr must be empty in --json mode${suffix}`)
  assert.equal(res.out.length, 1, `expected one JSON line${suffix}:\n${res.stdout}`)
  const parsed = JSON.parse(res.stdout) as JsonErr
  assert.equal(parsed.ok, false)
  return parsed
}

let cachedNodeOnlyDir: string | null = null

/** Returns a per-process temp directory containing only the current Node executable so co-located CLIs stay off PATH. */
export function nodeOnlyDir(): string {
  if (cachedNodeOnlyDir) return cachedNodeOnlyDir
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sidelit-node-only-')))
  const target = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
  try {
    fs.linkSync(process.execPath, target)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EXDEV' && code !== 'EPERM') {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
      throw err
    }
    if (process.platform !== 'win32') {
      try {
        fs.symlinkSync(process.execPath, target)
      } catch {
        fs.copyFileSync(process.execPath, target)
      }
    } else {
      fs.copyFileSync(process.execPath, target)
    }
  }
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  cachedNodeOnlyDir = dir
  return dir
}

let nextUnusedPid = 999_999_900

/** Returns a positive 32-bit PID verified not to belong to any live process and outside OS PID recycling ranges. */
export function deadPid(): number {
  while (isPidAlive(++nextUnusedPid)) {}
  return nextUnusedPid
}
