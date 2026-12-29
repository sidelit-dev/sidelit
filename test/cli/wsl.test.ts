// WSL wrapper contract: usage checks, argument rewriting, prompt stdin streaming, WSLENV isolation, and exit codes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { after, before, test } from 'node:test'
import { expectJsonErr, expectJsonOk } from '../helpers/cli.ts'

const CSC = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
const windows = { skip: process.platform !== 'win32' || !existsSync(CSC), timeout: 60_000 }
const WSL_SCRIPT = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'wsl.mjs')
const PEER_SCRIPT = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'sidelit.mjs')
const WSL_SCRIPT_POSIX = WSL_SCRIPT.replaceAll('\\', '/')

const NOT_INHERITED = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AI_AGENT',
  'WSLENV',
])
const COORDINATOR = [
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDECODE',
]
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !NOT_INHERITED.has(name.toUpperCase()) && !name.toUpperCase().startsWith('SIDELIT_'),
  ),
)

interface Capture {
  args: string[]
  stdin: string
  cwd: string
  env: Record<string, string>
}

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  out: string[]
  err: string[]
  firstOutAt?: number
  closedAt: number
}

interface FakeWslScript {
  stdout?: string | Buffer
  stdoutSplit?: number
  stderr?: string | Buffer
  stderrSplit?: number
  holdMs?: number
  exitCode?: number
}

let suiteDir = ''
let fakeWslExe = ''

before(() => {
  if (process.platform !== 'win32' || !existsSync(CSC)) return
  suiteDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-wsl-')))
  fakeWslExe = buildFakeWsl(suiteDir)
})

after(async () => {
  if (suiteDir) await rm(suiteDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

test(
  'usage validation rejects missing distro, missing command, missing option values, and missing prompt files',
  windows,
  async () => {
    const missingPrompt = join(suiteDir, 'does-not-exist.md')
    const cases: string[][] = [
      [],
      ['Ubuntu-24.04'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--cwd'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt-file'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt-file', missingPrompt],
    ]

    for (const args of cases) {
      resetFakeWsl()
      const res = await runWsl(args)
      assert.equal(
        res.code,
        1,
        `expected exit 1 for ${JSON.stringify(args)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      )
      assert.match(res.err.at(-1) ?? '', /^error: usage: \S/, `stderr for ${JSON.stringify(args)}:\n${res.stderr}`)
      assert.match(res.out.at(-1) ?? '', /^next: /, `stdout for ${JSON.stringify(args)}:\n${res.stdout}`)
      assert.equal(readCapture(), undefined, `fake wsl should not run for ${JSON.stringify(args)}`)
    }

    const jsonCases: string[][] = [
      ['--json'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--json', '--cwd'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--json', '--prompt-file'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt-file', missingPrompt, '--json'],
    ]
    for (const args of jsonCases) {
      resetFakeWsl()
      const res = await runWsl(args)
      assert.equal(
        res.code,
        1,
        `expected exit 1 for ${JSON.stringify(args)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      )
      assert.equal(res.stderr, '', `stderr must be empty in --json mode for ${JSON.stringify(args)}`)
      assert.equal(res.out.length, 1, `expected one JSON line for ${JSON.stringify(args)}:\n${res.stdout}`)
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean
        error: { code: string; message: string; next: string }
      }
      assert.equal(parsed.ok, false)
      assert.equal(parsed.error.code, 'usage')
      assert.match(parsed.error.message, /\S/)
      assert.equal(typeof parsed.error.next, 'string')
      assert.equal(readCapture(), undefined, `fake wsl should not run for ${JSON.stringify(args)}`)
    }
  },
)

test(
  'routes --cwd via BOOTSTRAP positional arg without --cd, preserves Linux paths, and verifies BOOTSTRAP cd/node checks',
  windows,
  async () => {
    const winCwd = 'D:\\Work Spaces\\Acme\\repo'
    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl([
      'Ubuntu-24.04',
      'start',
      '--agent',
      'codex',
      '--cwd',
      winCwd,
      '--title',
      '[WSL] Check',
      '--prompt',
      'Inspect the repo.',
    ])
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(cap.args.includes('--cd'), false, JSON.stringify(cap.args))
    assert.deepEqual(cap.args.slice(0, 5), ['-d', 'Ubuntu-24.04', '--exec', 'bash', '-lc'])
    const bootstrap = cap.args[5] ?? ''
    assert.equal(cap.args[6], 'sidelit')
    assert.equal(cap.args[7], PEER_SCRIPT)
    assert.equal(cap.args[8], winCwd)
    assert.deepEqual(cap.args.slice(9), [
      'start',
      '--agent',
      'codex',
      '--title',
      '[WSL] Check',
      '--prompt',
      'Inspect the repo.',
    ])

    // Without --cwd, no --cd flag is added, empty string occupies the cwd slot, and subcommand args pass through.
    resetFakeWsl({ stdout: 'next: none\n' })
    assert.equal((await runWsl(['Debian', 'wait', 'codex-12345678', '--timeout', '30'])).code, 0)
    const noCwdCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(noCwdCap.args.includes('--cd'), false, JSON.stringify(noCwdCap.args))
    assert.deepEqual(noCwdCap.args.slice(0, 5), ['-d', 'Debian', '--exec', 'bash', '-lc'])
    assert.equal(noCwdCap.args[6], 'sidelit')
    assert.equal(noCwdCap.args[7], PEER_SCRIPT)
    assert.equal(noCwdCap.args[8], '')
    assert.deepEqual(noCwdCap.args.slice(9), ['wait', 'codex-12345678', '--timeout', '30'])

    // A Linux-native --cwd path is passed verbatim in the cwd slot after PEER_SCRIPT without Windows path mangling.
    resetFakeWsl({ stdout: 'next: none\n' })
    assert.equal(
      (await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--cwd', '/home/dev/project', '--prompt', 'Hi']))
        .code,
      0,
    )
    const linuxCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(linuxCap.args.includes('--cd'), false, JSON.stringify(linuxCap.args))
    assert.equal(linuxCap.args[7], PEER_SCRIPT)
    assert.equal(linuxCap.args[8], '/home/dev/project')
    assert.deepEqual(linuxCap.args.slice(9), ['start', '--agent', 'codex', '--prompt', 'Hi'])

    // Relative --cwd . resolves to an absolute Windows path in the cwd slot after PEER_SCRIPT.
    resetFakeWsl({ stdout: 'next: none\n' })
    const relRes = await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--cwd', '.', '--prompt', 'Hi'])
    assert.equal(relRes.code, 0, relRes.stderr)
    const relCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(relCap.args.includes('--cd'), false, JSON.stringify(relCap.args))
    assert.equal(relCap.args[7], PEER_SCRIPT)
    assert.equal(relCap.args[8], suiteDir)
    assert.equal(win32.isAbsolute(relCap.args[8] ?? ''), true, `expected absolute cwd arg: ${relCap.args[8]}`)
    assert.deepEqual(relCap.args.slice(9), ['start', '--agent', 'codex', '--prompt', 'Hi'])

    // When --help is present alongside --cwd, the cwd slot is empty so help never fails on a missing directory.
    resetFakeWsl({ stdout: 'next: none\n' })
    const helpCwdRes = await runWsl(['Ubuntu-24.04', 'start', '--cwd', 'D:\\does-not-exist', '--help'])
    assert.equal(helpCwdRes.code, 0, helpCwdRes.stderr)
    const helpCwdCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(helpCwdCap.args.includes('--cd'), false, JSON.stringify(helpCwdCap.args))
    assert.equal(helpCwdCap.args[7], PEER_SCRIPT)
    assert.equal(helpCwdCap.args[8], '')
    assert.deepEqual(helpCwdCap.args.slice(9), ['start', '--help'])

    // BOOTSTRAP requires Node >= 24.3.
    const checkMatch = /node -e '([^']+)'/.exec(bootstrap) ?? /node -e "([^"]+)"/.exec(bootstrap)
    const checkCode = checkMatch?.[1] ?? assert.fail(`could not locate node version check in BOOTSTRAP:\n${bootstrap}`)
    for (const [ver, expectedStatus] of [
      ['24.2.0', 1],
      ['24.3.0', 0],
      ['25.0.0', 0],
    ] as const) {
      const probe = spawnSync(
        process.execPath,
        ['-e', `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(ver)} }); ${checkCode}`],
        { encoding: 'utf8', windowsHide: true },
      )
      assert.equal(
        probe.status,
        expectedStatus,
        `BOOTSTRAP node check for ${ver} returned ${probe.status} (stderr: ${probe.stderr})`,
      )
    }

    // Exercise BOOTSTRAP's cd handling directly when a local non-WSL bash (e.g. Git Bash) is installed.
    const localBash = findLocalBash()
    if (localBash) {
      const probeRoot = mkdtempSync(join(suiteDir, 'bootstrap-probe-'))
      const fakeHome = join(probeRoot, 'home')
      const fakeBin = join(fakeHome, '.local', 'bin')
      const startDir = join(probeRoot, 'start')
      const targetDir = join(probeRoot, 'target dir')
      const missingDir = join(probeRoot, 'missing-dir')
      for (const dir of [fakeBin, startDir, targetDir]) mkdirSync(dir, { recursive: true })

      const targetPosix = toPosixPath(targetDir)
      const missingPosix = toPosixPath(missingDir)
      const fakeWinTarget = 'D:\\Fake Work\\target dir'
      const fakeWinMissing = 'D:\\Fake Work\\missing-dir'
      writeFileSync(join(startDir, '.dir-id'), 'start', 'utf8')
      writeFileSync(join(targetDir, '.dir-id'), 'target', 'utf8')

      const fakeWslpath = join(fakeBin, 'wslpath')
      writeFileSync(
        fakeWslpath,
        [
          '#!/bin/sh',
          '[ "$1" = "-u" ] && shift',
          'case "$1" in',
          '  /*) printf "%s\\n" "$1" ;;',
          `  ${shQuote(PEER_SCRIPT)}) printf "%s\\n" "/fake/sidelit.mjs" ;;`,
          `  ${shQuote(fakeWinTarget)}) printf "%s\\n" ${shQuote(targetPosix)} ;;`,
          `  ${shQuote(fakeWinMissing)}) printf "%s\\n" ${shQuote(missingPosix)} ;;`,
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
        'utf8',
      )
      const fakeNode = join(fakeBin, 'node')
      writeFileSync(
        fakeNode,
        [
          '#!/bin/sh',
          `if [ "$1" = "-e" ]; then exec ${shQuote(toPosixPath(process.execPath))} "$@"; fi`,
          'dir_id=unknown',
          '[ -f .dir-id ] && read -r dir_id < .dir-id',
          'printf "DIR=%s\\n" "$dir_id"',
          'for a in "$@"; do printf "ARG=%s\\n" "$a"; done',
          '',
        ].join('\n'),
        'utf8',
      )
      chmodSync(fakeWslpath, 0o755)
      chmodSync(fakeNode, 0o755)

      const runBootstrap = (cwdArg: string, forwarded: string[]) =>
        spawnSync(localBash, ['-c', bootstrap, 'sidelit', PEER_SCRIPT, cwdArg, ...forwarded], {
          cwd: startDir,
          env: {
            HOME: toPosixPath(fakeHome),
            PATH: '/usr/bin:/bin',
            MSYS_NO_PATHCONV: '1',
          },
          encoding: 'utf8',
          windowsHide: true,
        })

      const winProbe = runBootstrap(fakeWinTarget, ['start', '--agent', 'codex'])
      assert.equal(winProbe.status, 0, winProbe.stderr)
      assert.deepEqual(lines(winProbe.stdout), [
        'DIR=target',
        'ARG=/fake/sidelit.mjs',
        'ARG=start',
        'ARG=--agent',
        'ARG=codex',
      ])

      const linuxProbe = runBootstrap(targetPosix, ['status'])
      assert.equal(linuxProbe.status, 0, linuxProbe.stderr)
      assert.deepEqual(lines(linuxProbe.stdout), ['DIR=target', 'ARG=/fake/sidelit.mjs', 'ARG=status'])

      const emptyProbe = runBootstrap('', ['wait', 'codex-12345678'])
      assert.equal(emptyProbe.status, 0, emptyProbe.stderr)
      assert.deepEqual(lines(emptyProbe.stdout), [
        'DIR=start',
        'ARG=/fake/sidelit.mjs',
        'ARG=wait',
        'ARG=codex-12345678',
      ])

      const missingLinuxProbe = runBootstrap(missingPosix, ['start', '--agent', 'codex'])
      assert.notEqual(missingLinuxProbe.status, 0, 'BOOTSTRAP must fail when Linux target directory does not exist')
      assert.equal(missingLinuxProbe.stdout.includes('ARG=/fake/sidelit.mjs'), false, missingLinuxProbe.stdout)

      const missingWinProbe = runBootstrap(fakeWinMissing, ['start', '--agent', 'codex'])
      assert.notEqual(missingWinProbe.status, 0, 'BOOTSTRAP must fail when Windows target directory does not exist')
      assert.equal(missingWinProbe.stdout.includes('ARG=/fake/sidelit.mjs'), false, missingWinProbe.stdout)

      // Repeatable --add-dir (Windows path with spaces + --add-dir= + Linux path passthrough).
      const addDirProbe = runBootstrap(fakeWinTarget, [
        'start',
        '--agent',
        'codex',
        '--add-dir',
        fakeWinTarget,
        `--add-dir=${fakeWinTarget}`,
        '--add-dir',
        '/home/dev/sibling',
      ])
      assert.equal(addDirProbe.status, 0, addDirProbe.stderr)
      assert.deepEqual(lines(addDirProbe.stdout), [
        'DIR=target',
        'ARG=/fake/sidelit.mjs',
        'ARG=start',
        'ARG=--agent',
        'ARG=codex',
        'ARG=--add-dir',
        `ARG=${targetPosix}`,
        `ARG=--add-dir=${targetPosix}`,
        'ARG=--add-dir',
        'ARG=/home/dev/sibling',
      ])
    }
  },
)

test(
  'forwards repeatable --add-dir and --add-dir= with Windows spaces and Linux passthrough, and rejects missing values',
  windows,
  async () => {
    const winWithSpaces = 'D:\\Work Spaces\\Sibling Repo'
    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl([
      'Ubuntu-24.04',
      'start',
      '--agent',
      'codex',
      '--add-dir',
      winWithSpaces,
      '--add-dir=/home/dev/linux-repo',
      '--add-dir',
      '.',
      '--prompt',
      'Inspect.',
    ])
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.deepEqual(cap.args.slice(9), [
      'start',
      '--agent',
      'codex',
      '--add-dir',
      winWithSpaces,
      '--add-dir',
      '/home/dev/linux-repo',
      '--add-dir',
      suiteDir,
      '--prompt',
      'Inspect.',
    ])

    resetFakeWsl()
    const missing = await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--add-dir'])
    assert.equal(missing.code, 1)
    assert.match(missing.err.at(-1) ?? '', /^error: usage: /)
    assert.equal(readCapture(), undefined)
  },
)

test(
  'streams --prompt-file bytes to WSL stdin as --prompt - and forwards piped --prompt - verbatim',
  windows,
  async () => {
    const promptPath = join(suiteDir, 'brief with spaces.md')
    const promptText = '  Review "edge cases" for naïve café € 🚀 & $HOME\nLine 2\n\n'
    writeFileSync(promptPath, promptText, 'utf8')

    resetFakeWsl({ stdout: 'ok\n' })
    const res = await runWsl([
      'Ubuntu-24.04',
      'start',
      '--agent',
      'codex',
      '--cwd',
      'C:\\repo',
      '--prompt-file',
      promptPath,
    ])
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(cap.args.includes('--prompt-file'), false, `should replace --prompt-file: ${JSON.stringify(cap.args)}`)
    assert.equal(
      cap.args.includes(promptPath),
      false,
      `should not leak Windows prompt path: ${JSON.stringify(cap.args)}`,
    )
    const promptIdx = cap.args.indexOf('--prompt')
    assert.ok(promptIdx >= 0, `expected --prompt - in ${JSON.stringify(cap.args)}`)
    assert.equal(cap.args[promptIdx + 1], '-')
    assert.equal(cap.stdin, promptText)

    // Direct `--prompt -` forwards caller stdin through to WSL.
    const piped = '  Direct stdin brief with UTF-8: café λ €\n'
    resetFakeWsl({ stdout: 'ok\n' })
    const pipedRes = await runWsl(['Ubuntu-24.04', 'send', 'codex-12345678', '--prompt', '-'], { stdin: piped })
    assert.equal(pipedRes.code, 0, pipedRes.stderr)
    const pipedCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    const pipedIdx = pipedCap.args.indexOf('--prompt')
    assert.ok(pipedIdx >= 0)
    assert.equal(pipedCap.args[pipedIdx + 1], '-')
    assert.equal(pipedCap.stdin, piped)
  },
)

test(
  'isolates WSLENV from Windows host vars, preserves nested-session guard, and self-routes sidelit.mjs next hints',
  windows,
  async () => {
    // Without SIDELIT_SESSION: host WSLENV and SIDELIT_HOME are not leaked; SIDELIT_COMMAND is exported.
    resetFakeWsl({ stdout: 'next: none\n' })
    const cleanRes = await runWsl(['Ubuntu-24.04', 'help'], {
      env: {
        WSLENV: 'SIDELIT_HOME/p:HOST_ONLY_VAR/u',
        SIDELIT_HOME: 'C:\\WindowsPeerHome',
        SIDELIT_COMMAND: 'node "C:/stale/wrong.mjs" OldDistro',
      },
    })
    assert.equal(cleanRes.code, 0, cleanRes.stderr)
    const cleanCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    const cleanEnv = caseInsensitiveEnv(cleanCap.env)
    const peerCmd = cleanEnv.get('SIDELIT_COMMAND') ?? ''
    assert.equal(peerCmd, `node "${WSL_SCRIPT_POSIX}" Ubuntu-24.04`)
    assert.equal(cleanEnv.get('SIDELIT_KEEP_ALIVE'), '1')

    const cleanWslEntries = (cleanEnv.get('WSLENV') ?? '').split(':').filter(Boolean)
    const cleanWslNames = wslEnvNames(cleanEnv.get('WSLENV'))
    assert.ok(cleanWslNames.includes('SIDELIT_COMMAND'), `WSLENV=${cleanEnv.get('WSLENV')}`)
    assert.ok(cleanWslEntries.includes('SIDELIT_KEEP_ALIVE/u'), `WSLENV=${cleanEnv.get('WSLENV')}`)
    assert.equal(cleanWslNames.includes('SIDELIT_HOME'), false, `WSLENV=${cleanEnv.get('WSLENV')}`)
    assert.equal(cleanWslNames.includes('HOST_ONLY_VAR'), false, `WSLENV=${cleanEnv.get('WSLENV')}`)
    assert.equal(cleanWslNames.includes('SIDELIT_SESSION'), false, `WSLENV=${cleanEnv.get('WSLENV')}`)

    // Inside a sub-session: SIDELIT_SESSION is forwarded so nested-session protection still applies in WSL.
    resetFakeWsl({ stdout: 'next: none\n' })
    const nestedRes = await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt', 'x'], {
      env: {
        WSLENV: 'SIDELIT_HOME/p:HOST_ONLY_VAR/u',
        SIDELIT_HOME: 'C:\\WindowsPeerHome',
        SIDELIT_SESSION: 'codex-deadbeef',
      },
    })
    assert.equal(nestedRes.code, 0, nestedRes.stderr)
    const nestedCap = readCapture() ?? assert.fail('fake wsl was not invoked')
    const nestedEnv = caseInsensitiveEnv(nestedCap.env)
    const nestedWslNames = wslEnvNames(nestedEnv.get('WSLENV'))
    assert.ok(nestedWslNames.includes('SIDELIT_COMMAND'), `WSLENV=${nestedEnv.get('WSLENV')}`)
    assert.ok(nestedWslNames.includes('SIDELIT_SESSION'), `WSLENV=${nestedEnv.get('WSLENV')}`)
    assert.equal(nestedWslNames.includes('SIDELIT_HOME'), false, `WSLENV=${nestedEnv.get('WSLENV')}`)
    assert.equal(nestedWslNames.includes('HOST_ONLY_VAR'), false, `WSLENV=${nestedEnv.get('WSLENV')}`)

    // Verify sidelit.mjs honours the exact SIDELIT_COMMAND produced by wsl.mjs.
    const isolatedHome = join(suiteDir, 'peer-home')
    mkdirSync(isolatedHome, { recursive: true })
    const helpRes = spawnSync(process.execPath, [PEER_SCRIPT, 'help'], {
      cwd: suiteDir,
      env: { ...inherited, SIDELIT_HOME: isolatedHome, SIDELIT_COMMAND: peerCmd },
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(helpRes.status, 0, helpRes.stderr)
    assert.ok(helpRes.stdout.includes(peerCmd), `help did not use SIDELIT_COMMAND:\n${helpRes.stdout}`)
    assert.equal(helpRes.stdout.includes('sidelit.mjs'), false, `help leaked sidelit.mjs:\n${helpRes.stdout}`)

    const badRes = spawnSync(process.execPath, [PEER_SCRIPT, 'no-such-command'], {
      cwd: suiteDir,
      env: { ...inherited, SIDELIT_HOME: isolatedHome, SIDELIT_COMMAND: peerCmd },
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(badRes.status, 1)
    assert.equal(lines(badRes.stdout).at(-1), `next: ${peerCmd} help`)
  },
)

test(
  'rejects giving both --prompt and --prompt-file in either order with usage without invoking WSL',
  windows,
  async () => {
    const promptPath = join(suiteDir, 'both-prompts.md')
    writeFileSync(promptPath, 'Prompt from file.\n', 'utf8')

    const textCases: string[][] = [
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt', 'Inline', '--prompt-file', promptPath],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt-file', promptPath, '--prompt', 'Inline'],
      ['Ubuntu-24.04', 'send', 'codex-12345678', '--prompt', 'Inline', '--prompt-file', promptPath],
      ['Ubuntu-24.04', 'send', 'codex-12345678', '--prompt-file', promptPath, '--prompt', 'Inline'],
    ]
    for (const args of textCases) {
      resetFakeWsl()
      const res = await runWsl(args)
      assert.equal(
        res.code,
        1,
        `expected exit 1 for ${JSON.stringify(args)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      )
      assert.match(res.err.at(-1) ?? '', /^error: usage: \S/, `stderr for ${JSON.stringify(args)}:\n${res.stderr}`)
      assert.match(res.out.at(-1) ?? '', /^next: /, `stdout for ${JSON.stringify(args)}:\n${res.stdout}`)
      assert.equal(readCapture(), undefined, `fake wsl should not run for ${JSON.stringify(args)}`)
    }

    for (const args of [
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt', 'Inline', '--prompt-file', promptPath, '--json'],
      ['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt-file', promptPath, '--prompt', 'Inline', '--json'],
    ]) {
      resetFakeWsl()
      const res = await runWsl(args)
      assert.equal(res.code, 1)
      assert.equal(res.stderr, '')
      assert.equal(res.out.length, 1)
      const parsed = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } }
      assert.equal(parsed.ok, false)
      assert.equal(parsed.error.code, 'usage')
      assert.equal(readCapture(), undefined)
    }
  },
)

test('forwards to WSL which agent is calling, and only the variables that are set', windows, async () => {
  for (const present of [
    ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE'],
    ['ANTIGRAVITY_CONVERSATION_ID', 'CODEX_THREAD_ID'],
    [],
  ]) {
    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl(['Ubuntu-24.04', 'list'], {
      env: Object.fromEntries(present.map((name) => [name, `value of ${name}`])),
    })
    assert.equal(res.code, 0, res.stderr)
    const env = caseInsensitiveEnv((readCapture() ?? assert.fail('fake wsl was not invoked')).env)
    const entries = (env.get('WSLENV') ?? '').split(':')
    for (const name of COORDINATOR) {
      const set = present.includes(name)
      const listed = entries.filter((entry) => entry.split('/')[0] === name)
      assert.deepEqual(listed, set ? [`${name}/u`] : [], `WSLENV=${env.get('WSLENV')}`)
      assert.equal(env.get(name), set ? `value of ${name}` : undefined)
    }
  }
})

test('safely quotes distro names containing spaces or shell metacharacters in SIDELIT_COMMAND', windows, async () => {
  const prefix = `node "${WSL_SCRIPT_POSIX}" `
  for (const distro of ['My Ubuntu 24.04', 'Ubuntu;24', 'Dev; "WSL" & test']) {
    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl([distro, 'help'])
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.deepEqual(cap.args.slice(0, 2), ['-d', distro])

    const peerCmd = caseInsensitiveEnv(cap.env).get('SIDELIT_COMMAND') ?? ''
    assert.ok(peerCmd.startsWith(prefix), `unexpected SIDELIT_COMMAND: ${peerCmd}`)
    const arg = peerCmd.slice(prefix.length)
    assert.notEqual(arg, distro, `distro was not quoted in ${peerCmd}`)
    if (arg.startsWith('"') && arg.endsWith('"')) {
      const inner = arg.slice(1, -1)
      assert.equal(/(^|[^\\])(?:\\\\)*"/.test(inner), false, `unescaped double quote in ${peerCmd}`)
      assert.equal(JSON.parse(arg), distro, `quoted distro mismatch in ${peerCmd}`)
    } else if (arg.startsWith("'") && arg.endsWith("'")) {
      const inner = arg.slice(1, -1)
      assert.equal(inner.includes("'"), false, `unescaped single quote in ${peerCmd}`)
      assert.equal(inner, distro, `quoted distro mismatch in ${peerCmd}`)
    } else {
      assert.fail(`distro arg is not quoted in ${peerCmd}`)
    }
  }
})

test('single-quotes distro names containing $ or backticks in SIDELIT_COMMAND', windows, async () => {
  const prefix = `node "${WSL_SCRIPT_POSIX}" `
  for (const distro of ['Dev$WSL', 'Ubuntu`24']) {
    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl([distro, 'help'])
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.deepEqual(cap.args.slice(0, 2), ['-d', distro])
    assert.equal(caseInsensitiveEnv(cap.env).get('SIDELIT_COMMAND'), `${prefix}'${distro}'`)
  }
})

test(
  'single-quotes SIDELIT_COMMAND and usage next hints when wsl.mjs lives in a path containing $',
  windows,
  async () => {
    const dollarDir = join(suiteDir, 'work$dir', 'scripts')
    mkdirSync(dollarDir, { recursive: true })
    const dollarWsl = join(dollarDir, 'wsl.mjs')
    const dollarPeer = join(dollarDir, 'sidelit.mjs')
    copyFileSync(WSL_SCRIPT, dollarWsl)
    copyFileSync(PEER_SCRIPT, dollarPeer)
    const dollarWslPosix = dollarWsl.replaceAll('\\', '/')

    resetFakeWsl({ stdout: 'next: none\n' })
    const res = await runWsl(['Ubuntu-24.04', 'help'], { script: dollarWsl })
    assert.equal(res.code, 0, res.stderr)
    const cap = readCapture() ?? assert.fail('fake wsl was not invoked')
    assert.equal(caseInsensitiveEnv(cap.env).get('SIDELIT_COMMAND'), `node '${dollarWslPosix}' Ubuntu-24.04`)

    resetFakeWsl()
    const bad = await runWsl([], { script: dollarWsl })
    assert.equal(bad.code, 1)
    assert.match(bad.err.at(-1) ?? '', /^error: usage: \S/)
    assert.ok(
      (bad.out.at(-1) ?? '').startsWith(`next: node '${dollarWslPosix}' `),
      `unexpected next line: ${bad.out.at(-1)}`,
    )
    assert.equal(readCapture(), undefined)

    resetFakeWsl()
    const badJson = await runWsl(['--json'], { script: dollarWsl })
    assert.equal(badJson.code, 1)
    assert.equal(badJson.stderr, '')
    const parsed = JSON.parse(badJson.stdout) as { ok: boolean; error: { code: string; next: string } }
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.code, 'usage')
    assert.ok(
      parsed.error.next.startsWith(`node '${dollarWslPosix}' `),
      `unexpected json next hint: ${parsed.error.next}`,
    )
    assert.equal(readCapture(), undefined)
  },
)

test('propagates stdout, stderr, and non-zero exit codes from the WSL process', windows, async () => {
  for (const exitCode of [0, 1, 42]) {
    const outText = `line one (${exitCode})\nnext: none\n`
    const errText = exitCode === 0 ? '' : `error: boom (${exitCode})\n`
    resetFakeWsl({ stdout: outText, stderr: errText, exitCode })
    const res = await runWsl(['Ubuntu-24.04', 'list', '--all'])
    assert.equal(res.code, exitCode)
    assert.equal(res.stdout, outText)
    assert.equal(res.stderr, errText)
  }
})

test(
  'in --json mode, raw non-JSON or UTF-16LE wsl.exe failures become a single config JSON error line with empty stderr',
  windows,
  async () => {
    // Raw UTF-16LE failure from wsl.exe (e.g. missing distro) on stdout with exit 127.
    resetFakeWsl({
      stdout: Buffer.from(
        'There is no distribution with the supplied name.\r\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n',
        'utf16le',
      ),
      exitCode: 127,
    })
    const utf16Res = await runWsl(['MissingDistro', 'list', '--all', '--json'])
    assert.equal(utf16Res.code, 1)
    assert.equal(utf16Res.stderr, '')
    assert.equal(utf16Res.out.length, 1, `expected one JSON line:\n${utf16Res.stdout}`)
    const utf16Json = JSON.parse(utf16Res.stdout) as {
      ok: boolean
      error: { code: string; message: string; next: string }
    }
    assert.equal(utf16Json.ok, false)
    assert.equal(utf16Json.error.code, 'config')
    assert.equal(utf16Json.error.message.includes('\0'), false, `NUL byte leaked in ${utf16Json.error.message}`)
    assert.match(utf16Json.error.message, /WSL_E_DISTRO_NOT_FOUND/)
    assert.equal(typeof utf16Json.error.next, 'string')
    assert.ok(utf16Json.error.next.length > 0)

    // Raw UTF-8 non-JSON failure on stderr (e.g. bash/cd/node failure) with empty stdout and exit 127.
    resetFakeWsl({
      stderr: 'bash: line 1: cd: /nonexistent/dir: No such file or directory\n',
      exitCode: 127,
    })
    const stderrRes = await runWsl(['Ubuntu-24.04', 'list', '--all', '--json'])
    assert.equal(stderrRes.code, 1)
    assert.equal(stderrRes.stderr, '')
    assert.equal(stderrRes.out.length, 1, `expected one JSON line:\n${stderrRes.stdout}`)
    const stderrJson = JSON.parse(stderrRes.stdout) as {
      ok: boolean
      error: { code: string; message: string; next: string }
    }
    assert.equal(stderrJson.ok, false)
    assert.equal(stderrJson.error.code, 'config')
    assert.match(stderrJson.error.message, /No such file or directory/)

    // Valid JSON error emitted by sidelit.mjs inside WSL passes through unchanged.
    const innerErr = JSON.stringify({
      ok: false,
      error: { code: 'not_found', message: 'There is no session "codex-ffffffff".', next: 'node ... list --all' },
    })
    resetFakeWsl({ stdout: `${innerErr}\n`, exitCode: 1 })
    const passErr = await runWsl(['Ubuntu-24.04', 'read', 'codex-ffffffff', '--json'])
    assert.equal(passErr.code, 1)
    assert.equal(passErr.stderr, '')
    assert.equal(passErr.out.length, 1)
    const parsedPassErr = JSON.parse(passErr.stdout) as { ok: boolean; error: { code: string } }
    assert.equal(parsedPassErr.ok, false)
    assert.equal(parsedPassErr.error.code, 'not_found')

    // Valid JSON success emitted by sidelit.mjs inside WSL passes through unchanged.
    const innerOk = JSON.stringify({ ok: true, result: { sessions: [], next: 'none' } })
    resetFakeWsl({ stdout: `${innerOk}\n`, exitCode: 0 })
    const passOk = await runWsl(['Ubuntu-24.04', 'list', '--all', '--json'])
    assert.equal(passOk.code, 0)
    assert.equal(passOk.stderr, '')
    assert.equal(passOk.out.length, 1)
    assert.deepEqual(JSON.parse(passOk.stdout), { ok: true, result: { sessions: [], next: 'none' } })
  },
)

test(
  'in --json mode, multi-byte UTF-8 stdout JSON and stderr keepalives split mid-character across chunks decode intact',
  windows,
  async () => {
    const text = '中文测试 🚀 — ’'.repeat(200)
    const outLine = JSON.stringify({ ok: true, result: { reply: { text }, next: 'none' } })
    const outBytes = Buffer.from(`${outLine}\n`, 'utf8')
    const outSplit = outBytes.indexOf(Buffer.from('中', 'utf8')) + 1
    assert.ok(outSplit > 0 && outSplit < outBytes.length)

    const keepaliveLine = JSON.stringify({ keepalive: true, elapsedSec: 1, note: '中文测试 🚀' })
    const errBytes = Buffer.from(`${keepaliveLine}\n`, 'utf8')
    const errSplit = errBytes.indexOf(Buffer.from('🚀', 'utf8')) + 2
    assert.ok(errSplit > 0 && errSplit < errBytes.length)

    resetFakeWsl({
      stdout: outBytes,
      stdoutSplit: outSplit,
      stderr: errBytes,
      stderrSplit: errSplit,
      exitCode: 0,
    })
    const res = await runWsl(['Ubuntu-24.04', 'read', 'codex-12345678', '--json'])
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.stdout.includes('\uFFFD'), false, 'stdout contains UTF-8 replacement character')
    assert.equal(res.stderr.includes('\uFFFD'), false, 'stderr contains UTF-8 replacement character')
    assert.equal(res.out.length, 1, `expected one JSON line:\n${res.stdout}`)
    assert.equal(res.stdout, `${outLine}\n`)
    assert.deepEqual(JSON.parse(res.stdout), { ok: true, result: { reply: { text }, next: 'none' } })
    assert.equal(res.stderr, `${keepaliveLine}\n`)
  },
)

test(
  'wsl.mjs handles top-level help, forwards version/help/leading --json to distro, and rejects invalid flags',
  windows,
  async () => {
    for (const args of [['--help'], ['-h']]) {
      resetFakeWsl()
      const res = await runWsl(args)
      assert.equal(res.code, 0, `${JSON.stringify(args)} stderr:\n${res.stderr}`)
      assert.equal(res.stderr, '')
      assert.ok(res.out.length >= 2, `expected help text for ${JSON.stringify(args)}:\n${res.stdout}`)
      assert.match(res.out.at(-1) ?? '', /^next: \S/)
      assert.equal(readCapture(), undefined, `fake wsl should not run for ${JSON.stringify(args)}`)
    }

    resetFakeWsl()
    const helpJson = expectJsonOk<{ next: string }>(await runWsl(['--help', '--json']), ['--help', '--json'])
    assert.equal(typeof helpJson.result.next, 'string')
    assert.equal(readCapture(), undefined, 'fake wsl should not run for --help --json')

    const forwarded: string[][] = [
      ['--version'],
      ['-v'],
      ['--help'],
      ['-h'],
      ['--json', 'version'],
      ['--json', '--help'],
    ]
    for (const trailing of forwarded) {
      resetFakeWsl({
        stdout: trailing.includes('--json') ? '{"ok":true,"result":{"next":"none"}}\n' : 'next: none\n',
      })
      const args = ['Ubuntu-24.04', ...trailing]
      const res = await runWsl(args)
      assert.equal(res.code, 0, `${JSON.stringify(args)} stderr:\n${res.stderr}`)
      const cap = readCapture() ?? assert.fail(`fake wsl was not invoked for ${JSON.stringify(args)}`)
      assert.deepEqual(cap.args.slice(0, 2), ['-d', 'Ubuntu-24.04'])
      const peerIdx = cap.args.indexOf(PEER_SCRIPT)
      assert.ok(peerIdx > 1, `missing sidelit.mjs path in ${JSON.stringify(cap.args)}`)
      assert.equal(cap.args[peerIdx + 1], '')
      assert.deepEqual(cap.args.slice(peerIdx + 2), trailing)
    }

    // Per-command --help bypasses --prompt-file read and forwards --help without streaming stdin.
    resetFakeWsl({ stdout: '{"ok":true,"result":{"next":"none"}}\n' })
    const subHelpArgs = ['Ubuntu-24.04', '--json', 'start', '--prompt-file', join(suiteDir, 'missing.md'), '--help']
    const subHelpRes = await runWsl(subHelpArgs)
    assert.equal(subHelpRes.code, 0, `${JSON.stringify(subHelpArgs)} stderr:\n${subHelpRes.stderr}`)
    const subHelpCap = readCapture() ?? assert.fail('fake wsl was not invoked for per-command --help')
    assert.deepEqual(subHelpCap.args.slice(0, 2), ['-d', 'Ubuntu-24.04'])
    const subHelpPeerIdx = subHelpCap.args.indexOf(PEER_SCRIPT)
    assert.ok(subHelpPeerIdx > 1, `missing sidelit.mjs path in ${JSON.stringify(subHelpCap.args)}`)
    assert.equal(subHelpCap.args[subHelpPeerIdx + 1], '')
    assert.ok(subHelpCap.args.slice(subHelpPeerIdx + 2).includes('--help'), JSON.stringify(subHelpCap.args))
    assert.equal(subHelpCap.stdin, '')

    // Literal -h as --prompt value is forwarded intact rather than treated as help.
    resetFakeWsl({ stdout: 'next: none\n' })
    const literalHelpArgs = ['Ubuntu-24.04', 'send', 'codex-12345678', '--prompt', '-h']
    const literalHelpRes = await runWsl(literalHelpArgs)
    assert.equal(literalHelpRes.code, 0, `${JSON.stringify(literalHelpArgs)} stderr:\n${literalHelpRes.stderr}`)
    const literalHelpCap = readCapture() ?? assert.fail('fake wsl was not invoked for --prompt -h')
    assert.deepEqual(literalHelpCap.args.slice(0, 2), ['-d', 'Ubuntu-24.04'])
    const literalHelpPeerIdx = literalHelpCap.args.indexOf(PEER_SCRIPT)
    assert.ok(literalHelpPeerIdx > 1, `missing sidelit.mjs path in ${JSON.stringify(literalHelpCap.args)}`)
    assert.equal(literalHelpCap.args[literalHelpPeerIdx + 1], '')
    assert.deepEqual(literalHelpCap.args.slice(literalHelpPeerIdx + 2), ['send', 'codex-12345678', '--prompt', '-h'])

    for (const args of [['--json'], ['Ubuntu-24.04', '--json'], ['Ubuntu-24.04', '--json', '--bogus']]) {
      resetFakeWsl()
      const err = expectJsonErr(await runWsl(args), args)
      assert.equal(err.error.code, 'usage')
      assert.equal(readCapture(), undefined, `fake wsl should not run for ${JSON.stringify(args)}`)
    }

    resetFakeWsl()
    const bogusText = await runWsl(['Ubuntu-24.04', '--bogus'])
    assert.equal(bogusText.code, 1)
    assert.match(bogusText.err.at(-1) ?? '', /^error: usage: \S/)
    assert.match(bogusText.out.at(-1) ?? '', /^next: /)
    assert.equal(readCapture(), undefined)
  },
)

test(
  'in --json mode, login-shell stdout banner lines are stripped for immediate JSON forwarding and banner-only exit 0 fails with config JSON',
  windows,
  async () => {
    const payload = { ok: true, result: { id: 'codex-12345678', keepRunning: true, next: 'wait' } }
    const jsonLine = JSON.stringify(payload)
    const withBanner = `Welcome to Ubuntu 24.04 LTS\n${jsonLine}\n`

    // Child stays open after writing banner + JSON: wsl.mjs forwards ONLY the JSON line immediately before close.
    resetFakeWsl({ stdout: withBanner, holdMs: 1_200, exitCode: 0 })
    const kept = await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt', 'Hi', '--json'])
    assert.equal(kept.code, 0, kept.stderr)
    assert.equal(kept.stderr, '')
    assert.equal(kept.out.length, 1, `expected single JSON line without banner:\n${kept.stdout}`)
    assert.equal(kept.stdout, `${jsonLine}\n`)
    assert.deepEqual(JSON.parse(kept.stdout), payload)
    assert.ok(kept.firstOutAt !== undefined, 'expected stdout data before close')
    assert.ok(
      kept.closedAt - kept.firstOutAt >= 400,
      `JSON line was not forwarded before child exited (delta=${kept.closedAt - kept.firstOutAt} ms)`,
    )

    // Child exits 0 immediately after banner + JSON: still forwards only the single-line JSON object.
    resetFakeWsl({ stdout: withBanner, exitCode: 0 })
    const immediate = await runWsl(['Ubuntu-24.04', 'start', '--agent', 'codex', '--prompt', 'Hi', '--json'])
    assert.equal(immediate.code, 0, immediate.stderr)
    assert.equal(immediate.stderr, '')
    assert.equal(immediate.out.length, 1, `expected single JSON line without banner:\n${immediate.stdout}`)
    assert.deepEqual(JSON.parse(immediate.stdout), payload)

    // Banner-only stdout with exit 0 in --json mode becomes a single-line config JSON error and exits 1.
    resetFakeWsl({ stdout: 'Welcome only\n', exitCode: 0 })
    const bannerOnly = await runWsl(['Ubuntu-24.04', 'list', '--all', '--json'])
    assert.equal(bannerOnly.code, 1)
    assert.equal(bannerOnly.stderr, '')
    assert.equal(bannerOnly.out.length, 1, `expected one JSON error line:\n${bannerOnly.stdout}`)
    const err = JSON.parse(bannerOnly.stdout) as {
      ok: boolean
      error: { code: string; message: string; next: string }
    }
    assert.equal(err.ok, false)
    assert.equal(err.error.code, 'config')
    assert.match(err.error.message, /\S/)
    assert.equal(typeof err.error.next, 'string')
  },
)

test(
  'in --json mode, a profile JSON object printed before sidelit error JSON on exit 1 is stripped so only the sidelit error JSON is output',
  windows,
  async () => {
    const profileLine = JSON.stringify({ ok: true, source: 'profile' })
    const sidelitError = {
      ok: false,
      error: {
        code: 'not_found',
        message: 'There is no session "codex-ffffffff".',
        next: `node "${WSL_SCRIPT_POSIX}" Ubuntu-24.04 list --all`,
      },
    }
    const errorLine = JSON.stringify(sidelitError)
    resetFakeWsl({ stdout: `${profileLine}\n${errorLine}\n`, exitCode: 1 })

    const res = await runWsl(['Ubuntu-24.04', 'read', 'codex-ffffffff', '--json'])
    assert.equal(res.code, 1)
    assert.equal(res.stderr, '')
    assert.equal(res.out.length, 1, `expected only the real sidelit error JSON line:\n${res.stdout}`)
    assert.equal(res.stdout, `${errorLine}\n`)
    assert.deepEqual(JSON.parse(res.stdout), sidelitError)
  },
)

// ── Helpers ─────────────────────────────────────────────────────────────────

function buildFakeWsl(dir: string): string {
  const cs = join(dir, 'fake-wsl.cs')
  const exe = join(dir, 'fake-wsl.exe')
  const escapedDir = dir.replaceAll('\\', '\\\\')
  writeFileSync(
    cs,
    `using System;
using System.Collections;
using System.IO;
using System.Text;

class FakeWsl {
  static readonly string Dir = "${escapedDir}";
  static readonly string[] Kept = "WSLENV PATH ${COORDINATOR.join(' ')}".Split(' ');
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

  static string J(string s) {
    var sb = new StringBuilder(s.Length + 2);
    sb.Append('"');
    foreach (char c in s) {
      if (c == '\\\\') sb.Append("\\\\\\\\");
      else if (c == '"') sb.Append("\\\\\\"");
      else if (c == '\\n') sb.Append("\\\\n");
      else if (c == '\\r') sb.Append("\\\\r");
      else if (c == '\\t') sb.Append("\\\\t");
      else if (c < 0x20) sb.AppendFormat("\\\\u{0:x4}", (int)c);
      else sb.Append(c);
    }
    sb.Append('"');
    return sb.ToString();
  }

  static void WriteStream(string filePath, string splitPath, Stream target) {
    if (!File.Exists(filePath)) return;
    byte[] b = File.ReadAllBytes(filePath);
    if (File.Exists(splitPath)) {
      int at = int.Parse(File.ReadAllText(splitPath, Utf8).Trim());
      target.Write(b, 0, at);
      target.Flush();
      System.Threading.Thread.Sleep(50);
      target.Write(b, at, b.Length - at);
      target.Flush();
      return;
    }
    target.Write(b, 0, b.Length);
    target.Flush();
  }

  static int Main(string[] args) {
    string stdin;
    using (var sr = new StreamReader(Console.OpenStandardInput(), Utf8)) {
      stdin = sr.ReadToEnd();
    }
    var sb = new StringBuilder();
    sb.Append("{\\"args\\":[");
    for (int i = 0; i < args.Length; i++) {
      if (i > 0) sb.Append(',');
      sb.Append(J(args[i]));
    }
    sb.Append("],\\"stdin\\":");
    sb.Append(J(stdin));
    sb.Append(",\\"cwd\\":");
    sb.Append(J(Environment.CurrentDirectory));
    sb.Append(",\\"env\\":{");
    bool first = true;
    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) {
      string k = e.Key.ToString();
      string u = k.ToUpperInvariant();
      if (!u.StartsWith("SIDELIT_") && Array.IndexOf(Kept, u) < 0) continue;
      if (!first) sb.Append(',');
      first = false;
      sb.Append(J(k));
      sb.Append(':');
      sb.Append(J(e.Value == null ? "" : e.Value.ToString()));
    }
    sb.Append("}}");
    File.WriteAllText(Path.Combine(Dir, "capture.json"), sb.ToString(), Utf8);

    using (var s = Console.OpenStandardError()) {
      WriteStream(Path.Combine(Dir, "stderr.bin"), Path.Combine(Dir, "stderr.split"), s);
    }
    using (var s = Console.OpenStandardOutput()) {
      WriteStream(Path.Combine(Dir, "stdout.bin"), Path.Combine(Dir, "stdout.split"), s);
    }
    string holdFile = Path.Combine(Dir, "hold.txt");
    if (File.Exists(holdFile)) {
      System.Threading.Thread.Sleep(int.Parse(File.ReadAllText(holdFile, Utf8).Trim()));
    }
    string exitFile = Path.Combine(Dir, "exit.txt");
    return File.Exists(exitFile) ? int.Parse(File.ReadAllText(exitFile, Utf8).Trim()) : 0;
  }
}
`,
    'utf8',
  )
  const compiled = spawnSync(CSC, ['/nologo', '/optimize-', `/out:${exe}`, cs], {
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(compiled.status, 0, `csc failed:\n${compiled.stdout}\n${compiled.stderr}`)
  return exe
}

function resetFakeWsl(script: FakeWslScript = {}): void {
  for (const name of [
    'capture.json',
    'stdout.bin',
    'stdout.split',
    'stderr.bin',
    'stderr.split',
    'hold.txt',
    'exit.txt',
  ]) {
    rmSync(join(suiteDir, name), { force: true })
  }
  if (script.stdout !== undefined) {
    if (Buffer.isBuffer(script.stdout)) writeFileSync(join(suiteDir, 'stdout.bin'), script.stdout)
    else writeFileSync(join(suiteDir, 'stdout.bin'), script.stdout, 'utf8')
  }
  if (script.stdoutSplit !== undefined)
    writeFileSync(join(suiteDir, 'stdout.split'), String(script.stdoutSplit), 'utf8')
  if (script.stderr !== undefined) {
    if (Buffer.isBuffer(script.stderr)) writeFileSync(join(suiteDir, 'stderr.bin'), script.stderr)
    else writeFileSync(join(suiteDir, 'stderr.bin'), script.stderr, 'utf8')
  }
  if (script.stderrSplit !== undefined)
    writeFileSync(join(suiteDir, 'stderr.split'), String(script.stderrSplit), 'utf8')
  if (script.holdMs !== undefined) writeFileSync(join(suiteDir, 'hold.txt'), String(script.holdMs), 'utf8')
  if (script.exitCode !== undefined) writeFileSync(join(suiteDir, 'exit.txt'), String(script.exitCode), 'utf8')
}

function readCapture(): Capture | undefined {
  const file = join(suiteDir, 'capture.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Capture) : undefined
}

function runWsl(
  args: string[],
  options: { env?: Record<string, string>; stdin?: string; script?: string } = {},
): Promise<RunResult> {
  const child = spawn(process.execPath, [options.script ?? WSL_SCRIPT, ...args], {
    cwd: suiteDir,
    env: { ...inherited, SIDELIT_WSL_BIN: fakeWslExe, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  if (options.stdin !== undefined) child.stdin.end(options.stdin, 'utf8')
  else child.stdin.end()

  let stdout = ''
  let stderr = ''
  let firstOutAt: number | undefined
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (firstOutAt === undefined && chunk.length > 0) firstOutAt = performance.now()
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const timer = setTimeout(() => child.kill(), 30_000)
  return new Promise<RunResult>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, out: lines(stdout), err: lines(stderr), firstOutAt, closedAt: performance.now() })
    })
  })
}

function wslEnvNames(value: string | undefined): string[] {
  return (value ?? '')
    .split(':')
    .filter(Boolean)
    .map((entry) => entry.split('/')[0]?.toUpperCase() ?? '')
}

function caseInsensitiveEnv(env: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]))
}

function lines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
}

function findLocalBash(): string | undefined {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : undefined
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  for (const candidate of [
    join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    join(programFiles, 'Git', 'bin', 'bash.exe'),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function toPosixPath(winPath: string): string {
  return winPath.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replaceAll('\\', '/')
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
