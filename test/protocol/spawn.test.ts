// Command resolution on PATH, environment scrubbing, stdio draining, and process-tree cleanup.
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import fs, {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { dropSessionMarkers } from '../../sidelit/scripts/protocol/index.ts'
import { resolveCommand, startCli } from '../../sidelit/scripts/protocol/spawn.ts'

const opts = { timeout: 30_000 }
const windows = { skip: process.platform !== 'win32', timeout: 30_000 }
const posix = { skip: process.platform === 'win32', timeout: 30_000 }
const fixture = join(import.meta.dirname, 'fixtures', 'fake-cli.mjs')
const fakeCli = { file: process.execPath, args: [fixture] }
const nodeDir = dirname(process.execPath)
const startDir = process.cwd()

// Finding a command

test('directories are searched in order, whichever kind of command they hold', windows, (t) => {
  const { dir } = workspace(t)
  const script = npmInstall(join(dir, 'first'))
  const node = put(join(dir, 'first', 'node.exe'))
  put(join(dir, 'second', 'agent.exe'))

  const command = resolveCommand('agent', searching(join(dir, 'first'), join(dir, 'second')))
  assert.deepEqual(command, { file: node, args: [script] })
})

test('an .exe wins over a shim in the same directory', windows, (t) => {
  const { dir } = workspace(t)
  npmInstall(dir)
  put(join(dir, 'node.exe'))
  const agent = put(join(dir, 'agent.exe'))

  assert.deepEqual(resolveCommand('agent', searching(dir)), { file: agent, args: [] })
})

test('empty and relative entries of PATH are not searched', windows, (t) => {
  const { dir } = workspace(t)
  const project = join(dir, 'project')
  put(join(project, 'agent.exe'))
  put(join(project, 'bin', 'agent.exe'))
  const agent = put(join(dir, 'tools', 'agent.exe'))
  process.chdir(project)

  const drive = project.slice(0, 2)
  const command = resolveCommand('agent', searching('', '.', 'bin', `${drive}bin`, join(dir, 'tools')))
  assert.deepEqual(command, { file: agent, args: [] })
})

test('a shim runs on the node.exe next to it, or else on the first one in PATH', windows, (t) => {
  const { dir } = workspace(t)
  const npm = join(dir, 'npm')
  const script = npmInstall(npm)
  const first = put(join(dir, 'first', 'node.exe'))
  put(join(dir, 'second', 'node.exe'))
  const pathEnv = searching(npm, dirname(first), join(dir, 'second'))

  assert.deepEqual(resolveCommand('agent', pathEnv), { file: first, args: [script] })
  const sibling = put(join(npm, 'node.exe'))
  assert.deepEqual(resolveCommand('agent', pathEnv), { file: sibling, args: [script] })
})

test('an npm native .exe .cmd shim unpacks directly to the executable without node.exe', windows, (t) => {
  const { dir } = workspace(t)
  const binDir = join(dir, 'bin')
  const exePath = join(dir, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  const nativeShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%dp0%\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
    '',
  ].join('\r\n')
  put(join(binDir, 'claude.cmd'), nativeShim)

  assert.throws(() => resolveCommand('claude', searching(binDir)), /not found/i)
  put(exePath)
  assert.deepEqual(resolveCommand('claude', searching(binDir)), {
    file: realpathSync.native(exePath),
    args: [],
  })
})

test('an npm 11.9.0 native .exe .cmd shim without endLocal unpacks directly to the executable', windows, (t) => {
  const { dir } = workspace(t)
  const binDir = join(dir, 'bin')
  const exePath = join(binDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  const nativeShim =
    '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
  put(join(binDir, 'claude.cmd'), nativeShim)

  assert.throws(() => resolveCommand('claude', searching(binDir)), /not found/i)
  put(exePath)
  assert.deepEqual(resolveCommand('claude', searching(binDir)), {
    file: realpathSync.native(exePath),
    args: [],
  })
})

test('a .cmd that npm did not write is an error', windows, (t) => {
  const { dir } = workspace(t)
  put(join(dir, 'node.exe'))
  put(join(dir, 'real-agent.exe'))
  put(join(dir, 'agent.cmd'), '@echo off\r\nset AGENT_MODE=fast\r\n"%~dp0real-agent.exe" %*\r\n')
  assert.throws(() => resolveCommand('agent', searching(dir)))

  npmInstall(dir)
  assert.ok(resolveCommand('agent', searching(dir)), 'with a real shim the same directory is fine')
})

test('the error for a missing CLI says a restart may be needed', opts, (t) => {
  const { dir } = workspace(t)
  assert.throws(() => resolveCommand('agent', searching(dir)), /restart/i)
})

test(
  'on Windows, an earlier PATH entry failing statSync with EACCES does not hide a valid shim later in PATH',
  windows,
  (t) => {
    const { dir } = workspace(t)
    const blocked = join(dir, 'blocked')
    const valid = join(dir, 'valid')
    mkdirSync(blocked)
    const script = npmInstall(valid)
    const node = put(join(valid, 'node.exe'))

    const realStatSync = fs.statSync
    const blockedLower = blocked.toLowerCase()
    Reflect.set(fs, 'statSync', (path: fs.PathLike, ...args: unknown[]) => {
      const target = String(path).toLowerCase()
      if (target === blockedLower || target.startsWith(`${blockedLower}\\`)) {
        throw Object.assign(new Error(`EACCES: permission denied, stat '${String(path)}'`), { code: 'EACCES' })
      }
      return (realStatSync as (...a: unknown[]) => unknown)(path, ...args)
    })
    syncBuiltinESMExports()
    t.after(() => {
      Reflect.set(fs, 'statSync', realStatSync)
      syncBuiltinESMExports()
    })

    assert.deepEqual(resolveCommand('agent', searching(blocked, valid)), { file: node, args: [script] })
  },
)

test('on macOS and Linux, the first absolute directory of PATH that holds the command wins', posix, (t) => {
  const { dir } = workspace(t)
  const project = join(dir, 'project')
  program(join(project, 'agent'))
  program(join(project, 'bin', 'agent'))
  mkdirSync(join(dir, 'first'))
  const agent = program(join(dir, 'second', 'agent'))
  program(join(dir, 'third', 'agent'))
  process.chdir(project)

  const dirs = ['first', 'second', 'third'].map((name) => join(dir, name))
  assert.deepEqual(resolveCommand('agent', searching('', '.', 'bin', ...dirs)), throughSh(agent))
})

test('on macOS and Linux, a file without an execute bit or a directory is passed over, not run', posix, (t) => {
  const { dir } = workspace(t)
  program(join(dir, 'first', 'agent'), 0o644)
  // A directory has execute bits too.
  mkdirSync(join(dir, 'second', 'agent'), { recursive: true })
  const dirs = ['first', 'second', 'third'].map((name) => join(dir, name))
  assert.throws(() => resolveCommand('agent', searching(...dirs)), /was not found on PATH/)

  const agent = program(join(dir, 'third', 'agent'))
  assert.deepEqual(resolveCommand('agent', searching(...dirs)), throughSh(agent))
})

test('on macOS and Linux, a script run through env resolves its interpreter on PATH', posix, (t) => {
  const { dir } = workspace(t)
  const agent = program(join(dir, 'tools', 'agent'), 0o755, '#!/usr/bin/env -S interp --flag\n')
  const interp = program(join(dir, 'system', 'interp'), 0o755, '')
  const pathEnv = searching(dirname(agent), dirname(interp))

  assert.deepEqual(resolveCommand('agent', pathEnv), { file: interp, args: ['--flag', agent] })
})

test('on macOS and Linux, a non-shebang executable symlink preserves its symlink path', posix, (t) => {
  const { dir } = workspace(t)
  const target = program(join(dir, 'tools', 'volta-shim'), 0o755, '\x7fELF')
  const binDir = join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const shim = join(binDir, 'agent')
  symlinkSync(target, shim)

  assert.deepEqual(resolveCommand('agent', searching(binDir)), { file: shim, args: [] })
})

// Starting it

test('a CLI behind a shim in a path with spaces gets its cwd and arguments exactly as given', opts, async (t) => {
  const { dir, script, report } = workspace(t)
  const npm = join(dir, 'npm global')
  npmInstall(npm, readFileSync(fixture))
  const cwd = join(dir, 'my project')
  mkdirSync(cwd)
  const args = [
    'two words',
    '',
    'say "hi"',
    '%PATH%',
    'a & b | c > d ^ e',
    'C:\\ends in\\',
    'one\ntwo',
    'naïve café € 🚀',
  ]

  await startCli({ command: resolveCommand('agent', searching(npm, nodeDir)), args: [script(), ...args], cwd })
  const seen = await report()
  assert.deepEqual({ args: seen.args, cwd: seen.cwd }, { args, cwd })
})

test("the launching agent's session markers do not reach the CLI, the person's settings do", opts, async (t) => {
  const { dir, script, report } = workspace(t)
  const markers = [
    ...['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'Claude_Code_Not_Invented_Yet', 'CLAUDE_EFFORT', 'CLAUDE_PID'],
    ...['CLAUDE_AGENT_SDK_VERSION', 'CODEX_THREAD_ID', 'codex_session_id', 'CODEX_WINDOWS_REGISTERED_CORE'],
    ...['ANTIGRAVITY_NOT_INVENTED_YET', 'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME'],
    ...['CODEX_TOOL_CALL_ID', 'CODEX_VERSION', 'CODEX_CI', 'CODEX_PERMISSION_PROFILE'],
    ...['CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS', 'CODEX_PLUGIN_METRICS_OUTPUT', 'CODEX_SANDBOX_NETWORK_DISABLED'],
  ]
  // What a person sets for every session on the machine has to get through.
  const settings = [
    ...['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CODE_USE_BEDROCK'],
    ...['CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY'],
    ...[
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
      'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
    ],
    ...['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CODEX_CA_CERTIFICATE', 'ANTIGRAVITY_DATA_DIR'],
  ]
  setEnv(t, Object.fromEntries([...markers, ...settings].map((name) => [name, 'from the service'])))

  await startCli({ command: fakeCli, args: [script()], cwd: dir })
  const names = Object.keys((await report()).env).map((name) => name.toUpperCase())
  const reached = (wanted: string[]) => wanted.filter((name) => names.includes(name.toUpperCase()))
  assert.deepEqual(reached(markers), [])
  assert.deepEqual(reached(settings), settings)
})

test('dropSessionMarkers removes session markers in place while keeping user auth and TLS settings', () => {
  const env: NodeJS.ProcessEnv = {
    CODEX_THREAD_ID: 'thread-1',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'sess-1',
    Claude_Code_Not_Invented_Yet: 'strip-me',
    ANTIGRAVITY_AGENT: '1',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
    ANTIGRAVITY_DATA_DIR: '/home/user/.antigravity-custom',
    CODEX_CA_CERTIFICATE: '/etc/ssl/codex-ca.pem',
    CODEX_HOME: '/home/user/.codex',
    CLAUDE_CONFIG_DIR: '/home/user/.claude',
    CLAUDE_CODE_CLIENT_CERT: '/etc/ssl/client.pem',
    CLAUDE_CODE_CLIENT_KEY: '/etc/ssl/client.key',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
  }
  dropSessionMarkers(env)
  assert.deepEqual(env, {
    ANTIGRAVITY_DATA_DIR: '/home/user/.antigravity-custom',
    CODEX_CA_CERTIFICATE: '/etc/ssl/codex-ca.pem',
    CODEX_HOME: '/home/user/.codex',
    CLAUDE_CONFIG_DIR: '/home/user/.claude',
    CLAUDE_CODE_CLIENT_CERT: '/etc/ssl/client.pem',
    CLAUDE_CODE_CLIENT_KEY: '/etc/ssl/client.key',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
  })
})

test('dropSessionMarkers preserves CLAUDE_CODE_CLIENT_KEY_PASSPHRASE alongside client cert and key when CLAUDECODE=1 is present', () => {
  const env: NodeJS.ProcessEnv = {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'sess-1',
    CLAUDE_CODE_CLIENT_CERT: '/etc/ssl/client.pem',
    CLAUDE_CODE_CLIENT_KEY: '/etc/ssl/client.key',
    CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'secret-passphrase',
  }
  dropSessionMarkers(env)
  assert.deepEqual(env, {
    CLAUDE_CODE_CLIENT_CERT: '/etc/ssl/client.pem',
    CLAUDE_CODE_CLIENT_KEY: '/etc/ssl/client.key',
    CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'secret-passphrase',
  })
})

test('dropSessionMarkers strips CODEX_INTERNAL_ORIGINATOR_OVERRIDE', () => {
  const env: NodeJS.ProcessEnv = {
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop',
    CODEX_HOME: '/home/user/.codex',
  }
  dropSessionMarkers(env)
  assert.deepEqual(env, {
    CODEX_HOME: '/home/user/.codex',
  })
})

test("a Claude session id that arrives without Claude's other markers is still dropped", opts, async (t) => {
  // As in WSL, where only the forwarded variables arrive.
  const alone = { CLAUDE_CODE_SESSION_ID: 'sess-1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096' }
  const env: NodeJS.ProcessEnv = { ...alone }
  dropSessionMarkers(env)
  assert.deepEqual(env, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096' })

  const { dir, script, report } = workspace(t)
  setEnv(t, { CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, ...alone })
  await startCli({ command: fakeCli, args: [script()], cwd: dir })
  const seen = (await report()).env
  assert.equal(seen.CLAUDE_CODE_SESSION_ID, undefined)
  assert.equal(seen.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '4096')
})

test('a service no agent launched passes on every setting of the person, spelled as it was', opts, async (t) => {
  const { dir, script, report } = workspace(t)
  setEnv(t, {
    CLAUDECODE: undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
    App_Test_Straße: 'kept',
  })

  await startCli({ command: fakeCli, args: [script()], cwd: dir })
  const { env } = await report()
  assert.partialDeepStrictEqual(env, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096', App_Test_Straße: 'kept' })
})

test('the caller has the last word on the environment, in whatever case it writes the names', windows, async (t) => {
  const { dir, script, report } = workspace(t)
  setEnv(t, { APP_TEST_SET: 'service', APP_TEST_REMOVED: 'service', CLAUDE_CODE_TEST: 'service' })

  const env = { app_test_set: 'caller', app_test_removed: null, CLAUDE_CODE_TEST: 'caller' }
  await startCli({ command: fakeCli, args: [script()], cwd: dir, env })
  const seen = Object.entries((await report()).env)
    .map(([name, value]) => [name.toUpperCase(), value] as const)
    .filter(([name]) => name.startsWith('APP_TEST_') || name === 'CLAUDE_CODE_TEST')
  assert.deepEqual(Object.fromEntries(seen), { APP_TEST_SET: 'caller', CLAUDE_CODE_TEST: 'caller' })
})

test('a process that cannot be started is a rejection', opts, async (t) => {
  const { dir } = workspace(t)
  const notAProgram = put(join(dir, 'agent.exe'), 'not a program')

  await assert.rejects(() => startCli({ command: { file: join(dir, 'gone.exe'), args: [] }, args: [], cwd: dir }))
  await assert.rejects(() => startCli({ command: { file: notAProgram, args: [] }, args: [], cwd: dir }))
  await assert.rejects(() => startCli({ command: fakeCli, args: [], cwd: join(dir, 'gone') }))
})

// While it runs, and when it ends

test('input still being written when the CLI dies does not take the service down', opts, async (t) => {
  const { dir, script, report } = workspace(t)
  const cli = await startCli({ command: fakeCli, args: [script({ ignoreStdin: true })], cwd: dir })
  await report()

  const written = new Promise((resolve) => cli.stdin.write(Buffer.alloc(1_000_000), resolve))
  process.kill(cli.pid)
  assert.ok((await written) instanceof Error, 'the pipe took it all: nothing was tested')
  // An error event without a listener is an uncaught exception, and that fails the test it happens in.
  await cli.exited
  await delay(50)
})

test('a CLI can flood stderr without blocking, and the last 8 KB are kept', opts, async (t) => {
  const { dir, script } = workspace(t)
  const cli = await startCli({ command: fakeCli, args: [script({ stderr: 100_000, exit: 0 })], cwd: dir })
  assert.deepEqual(await cli.exited, { code: 0, signal: null })

  await until('the last line', () => cli.stderrTail().endsWith('line 100000\n'))
  const tail = cli.stderrTail()
  assert.ok(tail.length > 8_000 && tail.length <= 8_192, `kept ${tail.length}`)
  assert.ok(numberedLines(100_000).endsWith(tail))
})

test('drained waits for a slow reader to get everything the CLI printed', opts, async (t) => {
  const { dir, script } = workspace(t)
  const cli = await startCli({ command: fakeCli, args: [script({ stdout: 20_000, exit: 0 })], cwd: dir })
  const chunks: Buffer[] = []
  const reading = (async () => {
    for await (const chunk of cli.stdout) {
      chunks.push(chunk)
      await delay(50)
    }
  })()

  await cli.drained
  assert.equal(Buffer.concat(chunks).toString(), numberedLines(20_000))
  await reading
})

test('a grandchild that holds stdout delays exited not at all and drained by about a second', opts, async (t) => {
  const { dir, script, grandchild } = workspace(t)
  const cli = await startCli({ command: fakeCli, args: [script({ grandchild: true, exit: 3 })], cwd: dir })
  cli.stdout.resume()

  assert.deepEqual(await cli.exited, { code: 3, signal: null })
  const exitedAt = Date.now()
  await cli.drained
  const waited = Date.now() - exitedAt
  assert.ok(waited < 3_000, `drained took ${waited} ms`)
  assert.ok(alive(await grandchild()), 'the grandchild was gone: nothing was tested')
  assert.equal(cli.stdout.readableEnded, false)
})

test('drained waits for stderr to end too, so what a descendant writes there after the exit is kept', {
  timeout: 30_000,
}, async (t) => {
  const { dir } = workspace(t)
  const marker = 'written after the root exited'
  const command = { file: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'late-stderr.mjs')] }
  const cli = await startCli({ command, args: [marker], cwd: dir })
  cli.stdout.resume()

  await cli.exited
  assert.ok(!cli.stderrTail().includes(marker), 'it came before the exit: nothing was tested')
  await cli.drained
  assert.match(cli.stderrTail(), new RegExp(marker))
})

// Closing it

test('close() takes the grandchild of a shim-installed CLI down with it', opts, async (t) => {
  const { dir, script, grandchild } = workspace(t)
  const npm = join(dir, 'npm global')
  npmInstall(npm, readFileSync(fixture))
  // This CLI exits when stdin ends. Closing stdin before the kill would put the grandchild out of reach.
  const command = resolveCommand('agent', searching(npm, nodeDir))
  const cli = await startCli({ command, args: [script({ grandchild: true })], cwd: dir })
  const pid = await grandchild()

  assert.deepEqual(await cli.close(), { cleanup: 'confirmed' })
  assert.equal(alive(cli.pid), false, 'confirmed, but the root is still there')
  await until('the grandchild to be gone', () => !alive(pid))
})

test('a project cannot slip in its own agent.cmd, node.exe or taskkill.exe', windows, async (t) => {
  const { dir, script, report } = workspace(t)
  const npm = join(dir, 'npm')
  npmInstall(npm, readFileSync(fixture))
  const project = join(dir, 'project')
  npmInstall(project, 'process.exit(1)')
  put(join(project, 'node.exe'), 'decoy')
  put(join(project, 'taskkill.exe'), 'decoy')
  // Agents' shells tend to set this. It keeps Windows from looking in the current directory, which is the trap here.
  setEnv(t, { NoDefaultCurrentDirectoryInExePath: undefined })
  process.chdir(project)

  const command = resolveCommand('agent', searching('', '.', npm, nodeDir))
  const cli = await startCli({ command, args: [script()], cwd: project })
  await report()
  assert.deepEqual(await cli.close(), { cleanup: 'confirmed' })
})

test('close() after the CLI exited by itself kills nothing and confirms nothing', opts, async (t) => {
  const { dir, script } = workspace(t)
  const cli = await startCli({ command: fakeCli, args: [script({ exit: 0 })], cwd: dir })
  await cli.exited

  const started: unknown[] = []
  const onStart = (message: unknown) => started.push(message)
  subscribe('child_process', onStart)
  t.after(() => unsubscribe('child_process', onStart))
  assert.deepEqual(await cli.close(), { cleanup: 'unconfirmed', root: 'exited' })
  assert.equal(started.length, 0, 'a kill by pid may hit whatever has that pid now')
})

test('when the tree cannot be killed, close() kills the root and does not call that confirmed', windows, async (t) => {
  const { dir, script, grandchild } = workspace(t)
  const { startCli, env } = await withoutTaskkill(t, dir)
  const args = [script({ grandchild: true, ignoreStdin: true })]
  const cli = await startCli({ command: fakeCli, args, cwd: dir, env })
  const pid = await grandchild()

  assert.deepEqual(await cli.close(), { cleanup: 'unconfirmed', root: 'exited' })
  assert.equal(alive(cli.pid), false)
  assert.ok(alive(pid), 'the whole tree went: nothing was tested')
})

test('a root that survives close() is reported alive, and closing again can still confirm', windows, async (t) => {
  const { dir, script, grandchild } = workspace(t)
  const { startCli, env, restoreTaskkill } = await withoutTaskkill(t, dir)
  const args = [script({ grandchild: true, ignoreStdin: true })]
  const cli = await startCli({ command: fakeCli, args, cwd: dir, env })
  const pid = await grandchild()

  refuseKills(t)
  assert.deepEqual(await cli.close(), { cleanup: 'unconfirmed', root: 'alive', rootPid: cli.pid })

  t.mock.restoreAll()
  restoreTaskkill()
  assert.deepEqual(await cli.close(), { cleanup: 'confirmed' })
  await until('the grandchild to be gone', () => !alive(pid))
})

test('on macOS and Linux, close() confirms only once the whole process group is gone', posix, async (t) => {
  const { dir } = workspace(t)
  // The root ends at SIGTERM; its child ignores that and outlives it, so only SIGKILL to the group can end both.
  const command = { file: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'process-group.mjs')] }
  const cli = await startCli({ command, args: [], cwd: dir })
  const [line] = await once(createInterface({ input: cli.stdout }), 'line')
  const grandchild = Number.parseInt(line, 10)

  assert.deepEqual(await cli.close(), { cleanup: 'confirmed' })
  assert.throws(() => process.kill(grandchild, 0), { code: 'ESRCH' }, 'confirmed, but the grandchild is still there')
  assert.throws(() => process.kill(-cli.pid, 0), { code: 'ESRCH' }, 'confirmed, but the group is still there')
})

// Helpers

/** See fixtures/fake-cli.mjs. */
type Script = { grandchild?: boolean; stdout?: number; stderr?: number; exit?: number; ignoreStdin?: boolean }

/** A fresh directory for one test, and the fake CLI's side of it. */
function workspace(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-spawn-')))
  const reportFile = join(dir, 'report.json')
  const beatFile = join(dir, 'beats.log')
  t.after(async () => {
    process.chdir(startDir)
    // The fake CLI and its grandchild end when the report is gone; until then they keep the directory busy.
    rmSync(reportFile, { force: true })
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return {
    dir,
    /** The argument that tells the fake CLI what to do. */
    script: ({ grandchild, ...rest }: Script = {}) =>
      JSON.stringify({ report: reportFile, grandchild: grandchild && beatFile, ...rest }),
    /** What the CLI saw, once it is up. */
    report: (): Promise<{ args: string[]; cwd: string; env: Record<string, string> }> =>
      until('the report', () => JSON.parse(readFileSync(reportFile, 'utf8'))),
    /** The grandchild's pid, once it is up. */
    grandchild: () => until('the grandchild', () => Number.parseInt(readFileSync(beatFile, 'utf8'), 10)),
  }
}

function put(path: string, content: string | Buffer = ''): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** Writes a script at `path` with these permission bits: on macOS and Linux only they make it a program. */
function program(path: string, mode = 0o755, content = '#!/bin/sh\n'): string {
  put(path, content)
  chmodSync(path, mode)
  return path
}

/** What a `#!/bin/sh` script at its real path `script` resolves to: the shell runs it. */
const throughSh = (script: string) => ({ file: '/bin/sh', args: [script] })

const searching = (...dirs: string[]) => dirs.join(delimiter)

/** Word for word what npm 11 writes for a package's script. */
const npmShim = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@vendor\\agent\\bin\\agent.mjs" %*',
  '',
].join('\r\n')

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** Installs `agent` into `dir` as `npm install -g` does and returns the script behind the shim. */
function npmInstall(dir: string, script: string | Buffer = ''): string {
  put(join(dir, 'agent.cmd'), npmShim)
  const target = put(join(dir, 'node_modules', '@vendor', 'agent', 'bin', 'agent.mjs'), script)
  program(join(dir, 'agent'), 0o755, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(target)} "$@"\n`)
  return target
}

/** Changes the service's own environment for one test; `undefined` removes a variable. */
function setEnv(t: TestContext, changes: Record<string, string | undefined>): void {
  const apply = (env: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  const before = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]))
  t.after(() => apply(before))
  apply(changes)
}

/**
 * The module on a machine whose System32 has no taskkill until `restoreTaskkill` puts it there. Loaded afresh, so that
 * it makes no difference whether the module reads %SystemRoot% once or every time.
 */
async function withoutTaskkill(t: TestContext, dir: string) {
  const realRoot = process.env.SystemRoot ?? ''
  const taskkill = join(realRoot, 'System32', 'taskkill.exe')
  const systemRoot = join(dir, 'windows')
  const system32 = join(systemRoot, 'System32')
  mkdirSync(system32, { recursive: true })
  setEnv(t, { SystemRoot: systemRoot })
  const fresh: typeof import('../../sidelit/scripts/protocol/spawn.ts') = await import(
    `../../sidelit/scripts/protocol/spawn.ts?${basename(dir)}`
  )
  return {
    startCli: fresh.startCli,
    /** For the CLI: node does not start without the real one. */
    env: { SystemRoot: realRoot },
    restoreTaskkill() {
      copyFileSync(taskkill, join(system32, 'taskkill.exe'))
      // taskkill cannot walk a tree without the real one either.
      process.env.SystemRoot = realRoot
    },
  }
}

/** Makes every kill from this process fail the way Node reports a denied one. No real process can be made to resist. */
function refuseKills(t: TestContext): void {
  const denied = () => Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' })
  const kill = process.kill.bind(process)
  t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess) {
    this.emit('error', denied())
    return false
  })
  t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (signal === 0) return kill(pid, 0)
    throw denied()
  })
}

const numberedLines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join('')

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/** Polls until the probe returns something truthy; one that throws has nothing yet. */
async function until<T>(what: string, probe: () => T): Promise<T> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const value = probe()
      if (value) return value
    } catch {
      // Not there yet.
    }
    await delay(20)
  }
  throw new Error(`gave up waiting for ${what}`)
}
