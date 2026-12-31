// Finds a vendor CLI on PATH, spawns it without cmd.exe, and tears down its process tree.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, closeSync, constants, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { AgentError, type Closed } from './types.ts'

const windows = process.platform === 'win32'
const taskkill = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')

/** An executable and leading arguments, always an absolute path and never through cmd.exe. */
export interface Command {
  file: string
  args: string[]
}

const targetArg = String.raw`([^"%:\r\n]+)" +%\*`
const exeTargetArg = String.raw`([^"%:\r\n]+\.exe)" +%\*`
const currentShim = new RegExp(
  String.raw`^@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\\?node\.exe" \(
SET "_prog=%dp0%\\?node\.exe"
\) ELSE \(
SET "_prog=node"
SET PATHEXT=%PATHEXT:;\.JS;=;%
\)
endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\?${targetArg}$`,
  'i',
)
const legacyShim = new RegExp(
  String.raw`^(?:@SETLOCAL\n)?@?IF EXIST "%~dp0\\?node\.exe" \(
"%~dp0\\?node\.exe" +"%~dp0\\?${targetArg}
\) ELSE \(
(?:@?SETLOCAL\n)?@?SET PATHEXT=%PATHEXT:;\.JS;=;%
node +"%~dp0\\?\1" +%\*
\)$`,
  'i',
)
const currentExeShim = new RegExp(
  String.raw`^@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
(?:endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?"(?:%dp0%|%~dp0%?)\\?${exeTargetArg}$`,
  'i',
)
const simpleExeShim = new RegExp(
  String.raw`^(?:@ECHO off\n)?(?:@?SETLOCAL\n)?@?"(?:%dp0%|%~dp0%?)\\?${exeTargetArg}$`,
  'i',
)

const fullyQualified = (p: string) =>
  windows ? win32.isAbsolute(p) && win32.parse(p).root.length > 1 : posix.isAbsolute(p)
function isFile(p: string): boolean {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

function isExecutable(p: string): boolean {
  try {
    if (!isFile(p)) return false
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

type ShimTarget = { kind: 'node' | 'exe'; target: string }

function unpackShim(shim: string): ShimTarget {
  const body = readFileSync(shim, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
  const script = (currentShim.exec(body) ?? legacyShim.exec(body))?.[1]
  if (script && !win32.isAbsolute(script)) return { kind: 'node', target: script }
  const exe = (currentExeShim.exec(body) ?? simpleExeShim.exec(body))?.[1]
  if (exe && !win32.isAbsolute(exe)) return { kind: 'exe', target: exe }
  throw new Error(`Cannot unpack "${shim}" as an npm shim.`)
}

function shebang(file: string): string[] | undefined {
  let fd = -1
  try {
    fd = openSync(file, 'r')
    const head = Buffer.alloc(256)
    const n = readSync(fd, head, 0, 256, 0)
    const line = head.subarray(0, n).toString('utf8').split('\n')[0] ?? ''
    const parts = line.startsWith('#!') ? line.slice(2).trim().split(/\s+/).filter(Boolean) : []
    return parts.length ? parts : undefined
  } catch (error) {
    if (fd === -1 && (error as NodeJS.ErrnoException).code === 'EACCES') return undefined
    throw error
  } finally {
    if (fd !== -1) closeSync(fd)
  }
}

const notFound = (name: string) =>
  Object.assign(
    new Error(`"${name}" was not found on PATH. Install it, or restart your coordinator if you just installed it.`),
    { code: 'not_installed' as const },
  )

/** Finds `name` in PATH: prefers .exe over npm .cmd shims on Windows, and unpacks shims into their target executable or node + script. */
export function resolveCommand(name: string, pathEnv = process.env.PATH ?? ''): Command {
  const dirs = pathEnv
    .split(windows ? ';' : ':')
    .map((entry) => (windows ? entry.trim().replace(/^"(.*)"$/, '$1') : entry))
    .filter(fullyQualified)

  if (!windows) {
    const file = dirs.map((dir) => posix.join(dir, name)).find(isExecutable)
    if (!file) throw notFound(name)
    const line = shebang(file)
    if (!line) return { file, args: [] }
    const real = realpathSync.native(file)
    const [interp = '', ...rest] = line
    if (posix.basename(interp) !== 'env') return { file: interp, args: [...rest, real] }
    const [program = '', ...flags] = rest[0] === '-S' ? rest.slice(1) : rest
    if (!program) return { file, args: [] }
    const found = resolveCommand(program, pathEnv)
    return { file: found.file, args: [...found.args, ...flags, real] }
  }

  for (const dir of dirs) {
    const exe = win32.join(dir, `${name}.exe`)
    if (isFile(exe)) return { file: realpathSync.native(exe), args: [] }
    const shim = win32.join(dir, `${name}.cmd`)
    if (!isFile(shim)) continue
    const unpacked = unpackShim(realpathSync.native(shim))
    const targetPath = win32.join(dir, unpacked.target)
    if (unpacked.kind === 'exe') {
      if (!isFile(targetPath)) throw new Error(`The executable "${targetPath}" named by "${shim}" was not found.`)
      return { file: realpathSync.native(targetPath), args: [] }
    }
    if (!isFile(targetPath)) throw new Error(`The script "${targetPath}" named by "${shim}" was not found.`)
    const args = [realpathSync.native(targetPath)]
    for (const nodeDir of [dir, ...dirs]) {
      const node = win32.join(nodeDir, 'node.exe')
      if (isFile(node)) return { file: realpathSync.native(node), args }
    }
    throw notFound('node.exe')
  }
  throw notFound(name)
}

export interface StartOptions {
  command: Command
  args: readonly string[]
  cwd: string
  env?: Record<string, string | null>
}

export interface Cli {
  readonly pid: number
  readonly stdin: Writable
  readonly stdout: Readable
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly drained: Promise<void>
  stderrTail(): string
  close(): Promise<Closed>
}

const sessionMarkers = new Set([
  ...['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_VERSION'],
  ...['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_WINDOWS_REGISTERED_CORE', 'CODEX_TOOL_CALL_ID'],
  ...['CODEX_VERSION', 'CODEX_CI', 'CODEX_PERMISSION_PROFILE', 'CODEX_SANDBOX_NETWORK_DISABLED'],
  ...['CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS', 'CODEX_PLUGIN_METRICS_OUTPUT', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'],
  ...['ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME'],
])
const sharedSettings =
  /^CLAUDE_CODE_(OAUTH_TOKEN|GIT_BASH_PATH|CA_CERTS|CLIENT_CERT|CLIENT_KEY(?:_PASSPHRASE)?|PROXY\w*|USE_.*|SKIP_.*_AUTH|DISABLE_.*|ENABLE_.*|MAX_.*|API_KEY_.*|SHELL\w*|TMPDIR|SUBAGENT_MODEL)$/

const hasParentMarker = (env: NodeJS.ProcessEnv) =>
  Object.entries(env).some(([key, value]) => value !== undefined && /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/i.test(key))

function isSessionMarker(key: string, fromParent: boolean): boolean {
  const folded = key.toUpperCase()
  if (sessionMarkers.has(folded) || (folded.startsWith('ANTIGRAVITY_') && folded !== 'ANTIGRAVITY_DATA_DIR'))
    return true
  return fromParent && folded.startsWith('CLAUDE_CODE_') && !sharedSettings.test(folded)
}

/** Removes parent coding-agent session markers from `env` in place while keeping user-level settings. */
export function dropSessionMarkers(env: NodeJS.ProcessEnv): void {
  const fromParent = hasParentMarker(env)
  for (const key of Object.keys(env)) {
    if (isSessionMarker(key, fromParent)) delete env[key]
  }
}

function childEnvironment(overrides: StartOptions['env']): NodeJS.ProcessEnv {
  const fromParent = hasParentMarker(process.env)
  const vars = new Map<string, [string, string | undefined]>()
  const named = (key: string) => (windows ? key.toUpperCase() : key)
  for (const entry of Object.entries(process.env)) {
    if (isSessionMarker(entry[0], fromParent)) continue
    vars.set(named(entry[0]), entry)
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    vars.set(named(key), [key, value ?? undefined])
  }
  return Object.fromEntries(vars.values())
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function allGone(gone: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (!gone()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

function descendants(pid: number): number[] | null {
  const res = spawnSync(isFile('/bin/ps') ? '/bin/ps' : '/usr/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  if (res.error || res.status !== 0) return null
  const children = new Map<number, number[]>()
  for (const row of (res.stdout ?? '').split('\n')) {
    const [child = 0, parent = 0] = row.trim().split(/\s+/).map(Number)
    if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const found: number[] = []
  for (let next = [pid]; next.length; next = next.flatMap((each) => children.get(each) ?? [])) {
    if (next[0] !== pid) found.push(...next)
  }
  return found
}

async function closeGroup(pid: number, hasExited: () => boolean): Promise<Closed> {
  const tree = descendants(pid)
  const targets = tree ? [-pid, ...tree] : [-pid, pid]
  const send = (signal: NodeJS.Signals) => {
    for (const target of targets)
      try {
        process.kill(target, signal)
      } catch {}
  }
  const gone = () => !alive(-pid) && (tree ? tree.every((each) => !alive(each)) : !alive(pid))
  send('SIGTERM')
  if (!(await allGone(gone, 2_000))) send('SIGKILL')
  if ((await allGone(gone, 2_000)) && tree !== null) return { cleanup: 'confirmed' }
  return hasExited()
    ? { cleanup: 'unconfirmed', root: 'exited' }
    : { cleanup: 'unconfirmed', root: 'alive', rootPid: pid }
}

async function closeTree(child: ChildProcess, pid: number): Promise<Closed> {
  const hasExited = () => child.exitCode !== null || child.signalCode !== null
  if (hasExited()) return { cleanup: 'unconfirmed', root: 'exited' }
  if (!windows) return closeGroup(pid, hasExited)

  try {
    const signal = AbortSignal.timeout(5_000)
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      signal,
    })
    killer.on('error', () => {})
    const [code] = await once(killer, 'exit', { signal })
    if (code === 0) {
      if (!hasExited()) await once(child, 'exit', { signal })
      return { cleanup: 'confirmed' }
    }
  } catch {
    // Fall back to killing the root handle directly.
  }
  if (!hasExited()) {
    child.kill('SIGKILL')
    try {
      await once(child, 'exit', { signal: AbortSignal.timeout(500) })
    } catch {}
  }
  return hasExited()
    ? { cleanup: 'unconfirmed', root: 'exited' }
    : { cleanup: 'unconfirmed', root: 'alive', rootPid: pid }
}

function finishReading(stream: Readable): Promise<void> {
  if (stream.readableEnded || stream.closed) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      stream.destroy()
      done()
    }, 1_000)
    function done() {
      clearTimeout(timer)
      stream.off('end', done)
      stream.off('close', done)
      resolve()
    }
    stream.once('end', done)
    stream.once('close', done)
  })
}

export async function startCli(options: StartOptions): Promise<Cli> {
  const { command, args, cwd, env } = options
  let cwdOk = false
  try {
    cwdOk = statSync(cwd).isDirectory()
  } catch {}
  if (!cwdOk) throw new AgentError('config', `Working directory "${cwd}" does not exist.`)
  const child = spawn(command.file, [...command.args, ...args], {
    cwd,
    env: childEnvironment(env),
    stdio: 'pipe',
    windowsHide: true,
    shell: false,
    detached: !windows,
  })
  const { stdin, stdout, stderr } = child
  for (const emitter of [child, stdin, stdout, stderr]) emitter.on('error', () => {})
  const limit = 8 * 1024
  let tail: Buffer = Buffer.alloc(0)
  stderr.on('data', (chunk: Buffer) => {
    tail =
      chunk.length >= limit
        ? Buffer.from(chunk.subarray(-limit))
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - limit)), chunk])
  })
  const exited: Cli['exited'] = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const drained = exited.then(() => Promise.all([finishReading(stdout), finishReading(stderr)])).then(() => {})
  await once(child, 'spawn')
  const pid = child.pid
  if (pid === undefined) throw new Error(`No process ID was assigned to "${command.file}".`)

  let closing: Promise<Closed> | undefined
  return {
    pid,
    stdin,
    stdout,
    exited,
    drained,
    stderrTail: () => tail.toString('utf8'),
    close() {
      closing ??= closeTree(child, pid).then((result) => {
        if (result.cleanup === 'unconfirmed') closing = undefined
        return result
      })
      return closing
    },
  }
}
