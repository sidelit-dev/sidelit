// The self-check: what doctor reports about Node, the agents' CLIs, sign-in, network, sessions folder and leftovers.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve, win32 } from 'node:path'
import { type TestContext, test } from 'node:test'
import { deadPid, nodeOnlyDir } from '../helpers/cli.ts'
import { installFakeCodex } from './fixtures/codex-bin.ts'

const opts = { timeout: 60_000 }
const PEER = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'sidelit.mjs')
const VERSION = 'codex-cli 0.173.0-test'
const T = '2026-12-10T09:00:00.000Z'

const NOT_INHERITED = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
])
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !NOT_INHERITED.has(name.toUpperCase()) && !name.toUpperCase().startsWith('SIDELIT_'),
  ),
)

test(
  'doctor prints checks in order, verifies codex and sign-in without starting a turn, and flags missing CLIs',
  opts,
  (t) => {
    const { doctor, home, bin } = rig(t)
    const run = doctor()
    assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const checks = run.out.slice(0, -1)
    for (const text of checks) assert.match(text, /^check=\S+ /, `not a check line: ${text}`)
    const rows = checks.map(fields)
    assert.deepEqual(
      rows.map((row) => [row.get('check'), row.get('agent')].filter(Boolean).join(' ')),
      ['node', 'config', 'cli codex', 'cli agy', 'cli claude', 'signin codex', 'network', 'sessions', 'leftover'],
    )
    const [, config, codex, agy, claude, signin, network, sessions] = rows as [
      Row,
      Row,
      Row,
      Row,
      Row,
      Row,
      Row,
      Row,
      Row,
    ]

    assert.equal(checks[0], `check=node ok=true version=${process.version} platform=${process.platform}`)
    assert.equal(config.get('ok'), 'true', checks[1])
    assert.equal(codex.get('ok'), 'true', checks[2])
    const path = value(codex, 'path')
    const abs = process.platform === 'win32' ? win32.isAbsolute(path) && /^[A-Za-z]:[\\/]/.test(path) : isAbsolute(path)
    assert.ok(abs, `not an absolute path: ${path}`)
    assert.ok(existsSync(path), `${path} does not exist`)
    assert.equal(value(codex, 'version'), VERSION)
    for (const [row, text] of [
      [agy, checks[3]],
      [claude, checks[4]],
    ] as const) {
      assert.equal(row.get('ok'), 'false', text)
      assert.ok(row.has('problem'), `no problem: ${text}`)
      assert.match(value(row, 'fix'), /\bInstall\b/, text)
    }
    assert.equal(signin.get('ok'), 'true', checks[5])
    assert.match(network.get('ok') ?? '', /^(true|false)$/)
    assert.equal(sessions.get('ok'), 'true', checks[7])
    assert.equal(resolve(value(sessions, 'dir')), join(home, 'sessions'))
    assert.equal(checks[8], 'check=leftover ok=true')

    const firstFailed = rows.find((row) => row.get('ok') === 'false') ?? assert.fail('no check failed')
    assert.equal(run.out.at(-1), `next: ${value(firstFailed, 'fix')}`)
    assert.deepEqual(turnsStarted(bin), [], 'doctor started a turn')
  },
)

test(
  'doctor lists a session whose leftover process still runs, not one whose process is gone, and writes no files',
  opts,
  (t) => {
    const { doctor, home } = rig(t)
    const leftover = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    t.after(() => leftover.kill())
    const alive = leftover.pid ?? assert.fail('the leftover process did not start')
    const gone = deadPid()
    stage(home, 'codex-0c0ffee0', alive)
    stage(home, 'codex-0dead0e0', gone)
    const before = snapshot(join(home, 'sessions'))

    const run = doctor()
    assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const leftovers = run.out.filter((text) => text.startsWith('check=leftover'))
    assert.equal(leftovers.length, 1, `not one leftover line:\n${run.stdout}`)
    const row = fields(leftovers[0])
    assert.equal(row.get('id'), 'codex-0c0ffee0')
    assert.equal(row.get('pid'), String(alive))
    assert.equal(row.get('ok'), 'false')
    assert.ok(row.has('problem') && row.has('fix'), leftovers[0])
    assert.deepEqual(snapshot(join(home, 'sessions')), before)
  },
)

test('a sessions entry that is not a folder fails the sessions and leftover checks, not doctor', opts, (t) => {
  const { doctor, home } = rig(t)
  writeFileSync(join(home, 'sessions'), 'not a folder')

  const run = doctor()
  assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  const rows = run.out.slice(0, -1).map(fields)
  assert.deepEqual(
    rows.map((row) => [row.get('check'), row.get('agent')].filter(Boolean).join(' ')),
    ['node', 'config', 'cli codex', 'cli agy', 'cli claude', 'signin codex', 'network', 'sessions', 'leftover'],
    run.stdout,
  )
  const [sessions, leftover] = rows.slice(-2) as [Row, Row]
  assert.equal(sessions.get('ok'), 'false', run.stdout)
  assert.equal(leftover.get('ok'), 'false', run.stdout)
  assert.match(value(leftover, 'problem'), /\bsessions\b/i)
  assert.match(value(leftover, 'problem'), /\bread\b|\bunreadable\b/i)
})

test(
  'doctor reports check=sessions ok=false without crashing when SIDELIT_HOME is a dangling symlink or missing drive',
  opts,
  (t) => {
    const { doctor, dir } = rig(t)

    const missingTarget = join(dir, 'missing-home-target')
    mkdirSync(missingTarget)
    const homeLink = join(dir, 'dangling-home')
    symlinkSync(missingTarget, homeLink, process.platform === 'win32' ? 'junction' : 'dir')
    rmSync(missingTarget, { recursive: true, force: true })

    const targets = [homeLink]
    if (process.platform === 'win32') {
      const unusedDrive = ['Z', 'Y', 'X', 'W', 'V', 'U', 'T', 'S', 'R', 'Q'].find(
        (letter) => !existsSync(`${letter}:\\`),
      )
      if (unusedDrive) targets.push(`${unusedDrive}:\\sidelit`)
    }

    for (const peerHome of targets) {
      const run = doctor(undefined, { SIDELIT_HOME: peerHome })
      assert.equal(
        run.code,
        0,
        `SIDELIT_HOME=${peerHome} exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
      )
      assert.match(run.out.at(-1) ?? '', /^next: /, `missing next line for ${peerHome}:\n${run.stdout}`)
      const rows = run.out.slice(0, -1).map(fields)
      const sessions = rows.find((row) => row.get('check') === 'sessions')
      assert.ok(sessions, `missing sessions row for ${peerHome}:\n${run.stdout}`)
      assert.equal(sessions.get('ok'), 'false', `sessions should fail for ${peerHome}:\n${run.stdout}`)
      assert.ok(value(sessions, 'problem').length > 0, `empty problem for ${peerHome}:\n${run.stdout}`)
      assert.ok(value(sessions, 'fix').length > 0, `empty fix for ${peerHome}:\n${run.stdout}`)
    }
  },
)

test(
  'doctor flags codex signin as failed when account/read reports no account with OpenAI auth required',
  opts,
  (t) => {
    const { doctor, bin } = rig(t)
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: object[] }
    script.rules.unshift({
      on: { method: 'account/read' },
      write: [[{ id: '$id', result: { account: null, requiresOpenaiAuth: true } }]],
    })
    writeFileSync(scriptFile, JSON.stringify(script))

    const run = doctor()
    assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const rows = run.out.slice(0, -1).map(fields)
    const signin = rows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'codex')
    assert.ok(signin, `missing codex signin row:\n${run.stdout}`)
    assert.equal(signin.get('ok'), 'false', run.stdout)
    assert.ok(signin.has('problem') && signin.has('fix'), run.stdout)

    const frames = readFileSync(join(bin, 'log.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((text) => JSON.parse(text) as { method?: string; params?: unknown })
    const accountReads = frames.filter((frame) => frame.method === 'account/read')
    assert.deepEqual(
      accountReads.map((frame) => frame.params),
      [{ refreshToken: false }],
    )
  },
)

test('doctor with an empty PATH directory flags all vendor CLIs as missing and skips sign-in checks', opts, (t) => {
  const { doctor, dir } = rig(t)
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin)

  const run = doctor(undefined, { PATH: emptyBin })
  assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
  const checks = run.out.slice(0, -1)
  const rows = checks.map(fields)
  assert.deepEqual(
    rows.map((row) => [row.get('check'), row.get('agent')].filter(Boolean).join(' ')),
    ['node', 'config', 'cli codex', 'cli agy', 'cli claude', 'network', 'sessions', 'leftover'],
  )
  for (const row of rows.filter((r) => r.get('check') === 'cli')) {
    assert.equal(row.get('ok'), 'false')
    assert.ok(row.has('problem'))
    assert.match(value(row, 'fix'), /\bInstall\b/)
  }
  const firstCli = rows.find((r) => r.get('check') === 'cli') ?? assert.fail('missing cli row')
  assert.equal(run.out.at(-1), `next: ${value(firstCli, 'fix')}`)
})

test(
  'doctor reports ok=false with an upgrade fix when an agent handshake emits an outdated-version warning',
  opts,
  (t) => {
    const current = rig(t)
    installFakeAgy(current.bin, '1.5.15')
    const currentRun = current.doctor()
    assert.equal(
      currentRun.code,
      0,
      `exit ${currentRun.code}\nstdout:\n${currentRun.stdout}\nstderr:\n${currentRun.stderr}`,
    )
    const currentRows = currentRun.out.slice(0, -1).map(fields)
    const currentAgy = currentRows.filter((row) => row.get('agent') === 'agy')
    assert.ok(currentAgy.length >= 2, `expected cli and signin rows for agy:\n${currentRun.stdout}`)
    assert.ok(
      currentAgy.every((row) => row.get('ok') === 'true'),
      `expected agy 1.5.15 checks to pass:\n${currentRun.stdout}`,
    )

    const outdated = rig(t)
    installFakeAgy(outdated.bin, '1.5.9')
    const outdatedRun = outdated.doctor()
    assert.equal(
      outdatedRun.code,
      0,
      `exit ${outdatedRun.code}\nstdout:\n${outdatedRun.stdout}\nstderr:\n${outdatedRun.stderr}`,
    )
    const outdatedRows = outdatedRun.out.slice(0, -1).map(fields)
    const outdatedAgy = outdatedRows.filter((row) => row.get('agent') === 'agy')
    const failed = outdatedAgy.find((row) => row.get('ok') === 'false')
    assert.ok(failed, `expected an agy check to fail for outdated agy 1.5.9:\n${outdatedRun.stdout}`)
    assert.match(value(failed, 'problem'), /1\.5\.9|1\.5\.15|predates|outdated|old/i, outdatedRun.stdout)
    assert.match(value(failed, 'fix'), /update|upgrade/i, outdatedRun.stdout)
  },
)

test(
  'doctor uses fast-path auth for claude, codex, and agy, surfaces planTier/authMethod, and flags expiring or expired logins',
  opts,
  (t) => {
    const soon = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString()
    const expired = new Date(Date.now() - 60 * 60 * 1000).toISOString()

    const fast = rig(t)
    const fastLog = join(fast.bin, 'fast-auth.jsonl')
    installOneShotCli(fast.bin, 'codex', 'codex-cli 0.177.3', fastLog, [
      "if (args[0] === 'login' && args[1] === 'status') { process.stdout.write('Logged in using ChatGPT\\n'); process.exit(0) }",
      'process.exit(2)',
    ])
    installOneShotCli(fast.bin, 'agy', 'agy 1.6.1', fastLog, [
      "if (args[0] === 'login' && args[1] === '--status') { process.stdout.write('Not signed in\\n'); process.exit(1) }",
      'process.exit(2)',
    ])
    installOneShotCli(fast.bin, 'claude', '2.1.358 (Claude Code)', fastLog, [
      `if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(${JSON.stringify(
        `${JSON.stringify({
          loggedIn: true,
          authMethod: 'oauth',
          planTier: 'max',
          apiProvider: 'firstParty',
          loginExpiresAt: soon,
        })}\n`,
      )}); process.exit(0) }`,
      'process.exit(2)',
    ])

    const run = fast.doctor()
    assert.equal(run.code, 0, `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const rows = run.out.slice(0, -1).map(fields)
    const codexSign = rows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'codex')
    const agySign = rows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'agy')
    const claudeSign = rows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'claude')

    assert.equal(codexSign?.get('ok'), 'true', run.stdout)
    assert.equal(value(codexSign, 'authMethod'), 'chatgpt')
    assert.equal(agySign?.get('ok'), 'false', run.stdout)
    assert.equal(agySign?.get('kind'), 'auth')
    assert.equal(claudeSign?.get('ok'), 'true', run.stdout)
    assert.equal(value(claudeSign, 'authMethod'), 'oauth')
    assert.equal(value(claudeSign, 'planTier'), 'max')
    assert.match(value(claudeSign, 'warning'), /expires in/i)

    const invoked = readFileSync(fastLog, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { name: string; args: string[] })
    assert.equal(
      invoked.some((entry) => entry.name === 'claude' && entry.args.includes('stream-json')),
      false,
      'fast-path claude auth must not launch a full stream-json session',
    )
    assert.equal(
      invoked.some((entry) => entry.name === 'agy' && entry.args[0] === 'acp'),
      false,
      'fast-path agy auth must not launch an acp session',
    )

    const expRig = rig(t)
    const expLog = join(expRig.bin, 'exp-auth.jsonl')
    installOneShotCli(expRig.bin, 'claude', '2.1.358 (Claude Code)', expLog, [
      `if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(${JSON.stringify(
        `${JSON.stringify({
          loggedIn: true,
          authMethod: 'oauth',
          planTier: 'pro',
          apiProvider: 'firstParty',
          loginExpiresAt: expired,
        })}\n`,
      )}); process.exit(0) }`,
      'process.exit(2)',
    ])
    const expRun = expRig.doctor()
    assert.equal(expRun.code, 0, expRun.stderr)
    const expClaude = expRun.out
      .slice(0, -1)
      .map(fields)
      .find((row) => row.get('check') === 'signin' && row.get('agent') === 'claude')
    assert.equal(expClaude?.get('ok'), 'false', expRun.stdout)
    assert.equal(expClaude?.get('kind'), 'auth')
    assert.match(value(expClaude, 'problem'), /expired/i)
  },
)

test('doctor reports codex windowsSandbox/readiness status on win32 with actionable guidance', {
  ...opts,
  skip: process.platform !== 'win32',
}, (t) => {
  for (const [status, expectedOk] of [
    ['ready', 'true'],
    ['notConfigured', 'false'],
    ['updateRequired', 'false'],
  ] as const) {
    const { doctor, bin } = rig(t)
    const scriptFile = join(bin, 'script.json')
    const script = JSON.parse(readFileSync(scriptFile, 'utf8')) as { rules: object[] }
    script.rules.unshift({
      on: { method: 'windowsSandbox/readiness' },
      write: [[{ id: '$id', result: { status } }]],
    })
    writeFileSync(scriptFile, JSON.stringify(script))

    const run = doctor()
    assert.equal(run.code, 0, `${status}: exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const sandbox = run.out
      .slice(0, -1)
      .map(fields)
      .find((row) => row.get('check') === 'sandbox' && row.get('agent') === 'codex')
    assert.ok(sandbox, `${status}: missing sandbox row:\n${run.stdout}`)
    assert.equal(sandbox.get('ok'), expectedOk, `${status}:\n${run.stdout}`)
    assert.equal(sandbox.get('status'), status, `${status}:\n${run.stdout}`)
    if (expectedOk === 'false') {
      assert.ok(value(sandbox, 'problem').length > 0, `${status}: missing problem`)
      assert.ok(value(sandbox, 'fix').length > 0, `${status}: missing fix`)
    }
  }
})

test(
  'doctor gates agy login --status on >= 1.5.28, checks Claude minimum version during fast-path auth, and surfaces writeBoundary',
  opts,
  (t) => {
    // 1. agy 1.5.25 (< 1.5.28) must fall back to ACP handshake without invoking `login --status`.
    const oldAgy = rig(t)
    installFakeAgy(oldAgy.bin, '1.5.25')
    const oldAgyRun = oldAgy.doctor()
    assert.equal(oldAgyRun.code, 0, oldAgyRun.stderr)
    const oldRows = oldAgyRun.out.slice(0, -1).map(fields)
    const oldAgyCli = oldRows.find((row) => row.get('check') === 'cli' && row.get('agent') === 'agy')
    const oldAgySign = oldRows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'agy')
    assert.equal(oldAgyCli?.get('ok'), 'true', oldAgyRun.stdout)
    assert.equal(oldAgyCli?.get('writeBoundary'), 'unrestricted')
    assert.equal(oldAgySign?.get('ok'), 'true', oldAgyRun.stdout)
    assert.equal(oldAgySign?.get('probe'), 'handshake')
    const agyFrames = readFileSync(join(oldAgy.bin, 'agy-log.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args?: string[] })
    assert.equal(
      agyFrames.some((entry) => entry.args?.[0] === 'login'),
      false,
      'agy < 1.5.28 must not run agy login --status',
    )

    // 2. Outdated Claude (< 2.1.220) with passing fast-path auth must fail cli check with upgrade fix,
    //    while agy 1.5.28 uses fast-path `login --status` (probe=auth).
    const gated = rig(t)
    const logFile = join(gated.bin, 'gated-auth.jsonl')
    installOneShotCli(gated.bin, 'agy', 'agy 1.5.28', logFile, [
      "if (args[0] === 'login' && args[1] === '--status') { process.stdout.write('Signed in via Google OAuth\\n'); process.exit(0) }",
      'process.exit(2)',
    ])
    installOneShotCli(gated.bin, 'claude', '2.1.200 (Claude Code)', logFile, [
      `if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(${JSON.stringify(
        `${JSON.stringify({ loggedIn: true, authMethod: 'oauth', planTier: 'pro', apiProvider: 'firstParty' })}\n`,
      )}); process.exit(0) }`,
      'process.exit(2)',
    ])

    const gatedRun = gated.doctor()
    assert.equal(gatedRun.code, 0, gatedRun.stderr)
    const gatedRows = gatedRun.out.slice(0, -1).map(fields)
    const codexCli = gatedRows.find((row) => row.get('check') === 'cli' && row.get('agent') === 'codex')
    const agySign = gatedRows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'agy')
    const claudeCli = gatedRows.find((row) => row.get('check') === 'cli' && row.get('agent') === 'claude')
    const claudeSign = gatedRows.find((row) => row.get('check') === 'signin' && row.get('agent') === 'claude')

    assert.equal(codexCli?.get('writeBoundary'), 'workspace-sandbox')
    assert.equal(agySign?.get('ok'), 'true', gatedRun.stdout)
    assert.equal(agySign?.get('probe'), 'auth')
    assert.equal(agySign?.get('authMethod'), 'google_oauth')
    assert.equal(claudeSign?.get('ok'), 'true', gatedRun.stdout)
    assert.equal(claudeSign?.get('probe'), 'auth')
    assert.equal(claudeCli?.get('ok'), 'false', gatedRun.stdout)
    assert.equal(claudeCli?.get('writeBoundary'), 'auto-mode')
    assert.match(value(claudeCli, 'problem'), /2\.1\.220/i)
    assert.match(value(claudeCli, 'fix'), /update/i)
  },
)

test('doctor probes CLI --version from os.tmpdir() instead of the caller workspace', opts, (t) => {
  const { doctor, bin, dir } = rig(t)
  const callerWorkspace = join(dir, 'untrusted-caller-workspace')
  mkdirSync(callerWorkspace)
  const logFile = join(bin, 'version-cwd.jsonl')
  installOneShotCli(bin, 'claude', '2.1.220 (Claude Code)', logFile, ['process.exit(2)'])

  const run = doctor(callerWorkspace)
  assert.equal(run.code, 0, run.stderr)

  const entries = readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { name: string; args: string[]; cwd: string })
  const versionCall = entries.find((entry) => entry.name === 'claude' && entry.args.includes('--version'))
  assert.ok(versionCall, `expected claude --version call in ${JSON.stringify(entries)}`)
  assert.equal(realpathSync.native(versionCall.cwd), realpathSync.native(tmpdir()))
  assert.notEqual(realpathSync.native(versionCall.cwd), realpathSync.native(callerWorkspace))
})

// ── Helpers ─────────────────────────────────────────────────────────────────

type Row = Map<string, string>

interface Run {
  code: number | null
  stdout: string
  stderr: string
  out: string[]
}

function rig(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-doctor-')))
  const home = join(dir, 'sidelit-home')
  const user = join(dir, 'user')
  const work = join(dir, 'work')
  const bin = join(dir, 'bin')
  for (const folder of [home, user, work]) mkdirSync(folder)
  installFakeCodex(bin)
  const script = join(bin, 'script.json')
  writeFileSync(script, JSON.stringify({ ...JSON.parse(readFileSync(script, 'utf8')), version: VERSION }))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const env = {
    ...inherited,
    PATH: process.platform === 'win32' ? `${bin}${delimiter}${nodeOnlyDir()}` : bin,
    SIDELIT_HOME: home,
    HOME: user,
    USERPROFILE: user,
  }

  function doctor(cwd = work, extraEnv: Record<string, string> = {}): Run {
    const result = spawnSync(process.execPath, [PEER, 'doctor'], {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    const { status: code, stdout, stderr } = result
    return { code, stdout, stderr, out: stdout === '' ? [] : stdout.replace(/\r?\n$/, '').split(/\r?\n/) }
  }
  return { doctor, home, bin, dir }
}

function stage(home: string, id: string, pid: number): void {
  const dir = join(home, 'sessions', id)
  mkdirSync(dir, { recursive: true })
  const meta = {
    v: 4,
    id,
    agent: 'codex',
    cwd: home,
    title: null,
    owner: null,
    nativeId: 'thread-9',
    model: 'gpt-6.3-astra',
    effort: 'high',
    permission: 'readonly',
    status: 'idle',
    turn: 1,
    lastTurn: { n: 1, outcome: 'stopped', startedAt: T, endedAt: T, tools: 0 },
    stallAfterSec: null,
    cleanup: 'unconfirmed',
    leftoverPid: pid,
    createdAt: T,
    updatedAt: T,
    workerPid: null,
    port: null,
    token: null,
  }
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
}

function turnsStarted(bin: string): object[] {
  const log = join(bin, 'log.jsonl')
  if (!existsSync(log)) return []
  const frames = readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return frames.map((text) => JSON.parse(text) as { method?: string }).filter((frame) => frame.method === 'turn/start')
}

function snapshot(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => {
      const stat = statSync(join(root, name))
      return [name, stat.isFile() ? `${stat.mtimeMs} ${readFileSync(join(root, name), 'utf8')}` : 'directory']
    }),
  )
}

function fields(text: string | undefined): Row {
  if (text === undefined) assert.fail('There is no such line.')
  const found: Row = new Map()
  const pair = /([A-Za-z][\w.]*)=("(?:[^"\\]|\\.)*"|[^\s"]+)(?: |$)/y
  while (pair.lastIndex < text.length) {
    const match = pair.exec(text) ?? assert.fail(`Not a field line: ${text}`)
    found.set(match[1] as string, match[2] as string)
  }
  return found
}

function value(row: Row, name: string): string {
  const raw = row.get(name) ?? assert.fail(`no ${name} in ${[...row].map(([k, v]) => `${k}=${v}`).join(' ')}`)
  return raw.startsWith('"') ? JSON.parse(raw) : raw
}

function installOneShotCli(bin: string, name: string, version: string, logFile: string, handlerLines: string[]): void {
  const shQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
  const script = join(bin, `fake-${name}-fast.mjs`)
  const shim = [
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
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-${name}-fast.mjs" %*`,
    '',
  ].join('\r\n')
  writeFileSync(join(bin, `${name}.cmd`), shim)
  writeFileSync(
    script,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, cwd: process.cwd() }) + '\\n')`,
      `if (args.includes('--version')) { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0) }`,
      ...handlerLines,
      '',
    ].join('\n'),
  )
  writeFileSync(join(bin, name), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(join(bin, name), 0o755)
}

function installFakeAgy(bin: string, version: string): void {
  const shQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
  const script = join(bin, 'fake-agy.mjs')
  const shim = [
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
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-agy.mjs" %*',
    '',
  ].join('\r\n')
  writeFileSync(join(bin, 'agy.cmd'), shim)
  writeFileSync(
    script,
    [
      "import { readFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "import { pathToFileURL } from 'node:url'",
      "const script = join(import.meta.dirname, 'agy-script.json')",
      "const { player } = JSON.parse(readFileSync(script, 'utf8'))",
      'process.argv.splice(2, 0, script)',
      'await import(pathToFileURL(player).href)',
      '',
    ].join('\n'),
  )
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(join(bin, 'agy'), 0o755)

  const select = (id: string, category: string, currentValue: string) => ({
    id,
    name: id,
    category,
    type: 'select',
    currentValue,
    options: [{ value: currentValue, name: currentValue }],
  })
  const configOptions = [
    select('model', 'model', 'gemini-3.8-flash'),
    select('thinking_level', 'thought_level', 'high'),
    select('mode', 'mode', 'default'),
  ]
  const rules = [
    {
      on: { method: 'initialize' },
      write: [
        [
          {
            id: '$id',
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { list: {}, resume: {} },
                _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
              },
              agentInfo: { name: 'antigravity-acp', title: 'Google Antigravity', version },
            },
          },
        ],
      ],
    },
    {
      on: { method: 'session/new' },
      write: [[{ id: '$id', result: { sessionId: 'agy-1', configOptions } }]],
    },
  ]
  const player = join(import.meta.dirname, '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  writeFileSync(
    join(bin, 'agy-script.json'),
    JSON.stringify({ player, log: join(bin, 'agy-log.jsonl'), env: [], jsonrpc: true, version, rules }),
  )
}
