// Background worker end to end: starts on a v4 meta, runs a fake codex CLI, and serves loopback control calls.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { call, type SendReply } from '../../sidelit/scripts/host/control.ts'
import {
  appendEvent,
  type Meta,
  newSessionId,
  readEvents,
  readMeta,
  readReply,
  sessionDir,
  writeMeta,
} from '../../sidelit/scripts/host/store.ts'
import { deadPid } from '../helpers/cli.ts'
import { type FakeCodexOptions, installFakeCodex, THREAD } from './fixtures/codex-bin.ts'

const opts = { timeout: 60_000 }
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-worker-')))
process.env.SIDELIT_HOME = home
after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
const workerScript = join(import.meta.dirname, '..', '..', 'sidelit', 'scripts', 'host', 'worker.ts')
const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')

test("a worker records where it listens, then turns idle with the CLI's conversation id", opts, async (t) => {
  const rig = launch(t, { codex: { initializeAfterMs: 800 } })
  const reachable = await rig.until('the worker fields', (meta) => meta.workerPid !== null)
  assert.equal(reachable.workerPid, rig.worker.pid)
  assert.ok(Number.isInteger(reachable.port) && Number(reachable.port) > 0, `port ${reachable.port}`)
  assert.match(String(reachable.token), /^[0-9a-f]{32}$/i)
  assert.partialDeepStrictEqual(reachable, { status: 'starting', nativeId: null })

  const idle = await rig.until('idle', (meta) => meta.status === 'idle')
  assert.equal(idle.nativeId, THREAD)
  assert.deepEqual([idle.workerPid, idle.port, idle.token], [reachable.workerPid, reachable.port, reachable.token])
})

test('a send opens turn 1, and after the reply the session is idle with the reply on disk', opts, async (t) => {
  const rig = launch(t, { codex: { reply: 'The diff is fine.' } })
  const ready = await rig.until('idle', (meta) => meta.status === 'idle')
  const sent = await call<SendReply>(ready, 'send', { text: 'Review the diff.' })
  assert.deepEqual(sent, { turn: 1 })

  const ended = await rig.until(
    'the end of turn 1',
    (meta) => meta.status === 'idle' && meta.lastTurn?.outcome !== undefined,
  )
  assert.equal(ended.turn, 1)
  assert.partialDeepStrictEqual(ended.lastTurn, { n: 1, outcome: 'done' })
  assert.equal('replyFile' in (ended.lastTurn ?? {}), false)
  assert.equal('replyChars' in (ended.lastTurn ?? {}), false)
  assert.equal(readReply(rig.id, 'reply-1.md'), 'The diff is fine.')
})

test('stop returns with meta idle, confirmed and without worker fields, and the worker exits', opts, async (t) => {
  const rig = launch(t)
  const ready = await rig.until('idle', (meta) => meta.status === 'idle')
  await call(ready, 'stop', {})
  const stopped = { status: 'idle', cleanup: 'confirmed', workerPid: null, port: null, token: null }
  assert.partialDeepStrictEqual(readMeta(rig.id), stopped)
  assert.equal(await within(rig.exited, 10_000, 'still running'), 0)
})

test('a turn whose worker died is reconciled as interrupted before the new worker starts', opts, async (t) => {
  const rig = launch(t, {
    meta: {
      status: 'running',
      nativeId: THREAD,
      turn: 1,
      lastTurn: { n: 1, startedAt: new Date(Date.now() - 60_000).toISOString(), model: 'vendor-model', tools: 0 },
      workerPid: deadPid(),
      port: 9,
      token: 'f'.repeat(32),
    },
    events: [{ type: 'input', text: 'Review the branch.' }],
  })

  const reachable = await rig.until('the new worker fields', (meta) => meta.workerPid === rig.worker.pid)
  assert.partialDeepStrictEqual(reachable, { turn: 1, lastTurn: { n: 1, outcome: 'interrupted' } })
  const ends = readEvents(rig.id, 1).filter((event) => event.type === 'turn_end')
  assert.partialDeepStrictEqual(ends, [{ turn: 1, outcome: 'interrupted', model: 'vendor-model' }])
  await rig.until('idle', (meta) => meta.status === 'idle')
})

test('the agent CLI runs with SIDELIT_SESSION set to the session id', opts, async (t) => {
  const rig = launch(t)
  await rig.until('idle', (meta) => meta.status === 'idle')
  assert.equal(rig.codex?.launch()?.env.SIDELIT_SESSION, rig.id)
})

test('a missing CLI is recorded as a failed start of kind config, and the worker exits with 1', opts, async (t) => {
  const rig = launch(t, { codex: false })
  assert.equal(await within(rig.exited, 20_000, 'still running'), 1, rig.stderr())
  const meta = readMeta(rig.id)
  const failed = { turn: 0, lastTurn: { n: 0, outcome: 'error', kind: 'config' } }
  assert.partialDeepStrictEqual(meta, { ...failed, workerPid: null, port: null, token: null })
  assert.match(String(meta?.lastTurn?.detail), /codex/)
})

test(
  'relaunching preserves an already-relaxed stallAfterSec and upgrades a legacy lower value to the agent default',
  opts,
  async (t) => {
    const relaxed = launch(t, {
      agent: 'agy',
      meta: { status: 'idle', nativeId: 'agy-1', stallAfterSec: 1800 },
    })
    const relaxedIdle = await relaxed.until(
      'idle',
      (meta) => meta.workerPid === relaxed.worker.pid && meta.status === 'idle',
    )
    assert.equal(relaxedIdle.stallAfterSec, 1800)

    const legacy = launch(t, {
      agent: 'agy',
      meta: { status: 'idle', nativeId: 'agy-1', stallAfterSec: 300 },
    })
    const legacyIdle = await legacy.until(
      'idle',
      (meta) => meta.workerPid === legacy.worker.pid && meta.status === 'idle',
    )
    assert.equal(legacyIdle.stallAfterSec, 600)
  },
)

test(
  'relaunching clears stale cleanup and dead leftoverPid on starting, but preserves unconfirmed cleanup with an alive leftoverPid',
  opts,
  async (t) => {
    const confirmed = launch(t, {
      codex: { initializeAfterMs: 800 },
      meta: { status: 'idle', nativeId: THREAD, cleanup: 'confirmed', leftoverPid: null },
    })
    const confirmedStarting = await confirmed.until('starting', (meta) => meta.workerPid === confirmed.worker.pid)
    assert.partialDeepStrictEqual(confirmedStarting, { status: 'starting', cleanup: null, leftoverPid: null })

    const dead = deadPid()
    const staleLeftover = launch(t, {
      codex: { initializeAfterMs: 800 },
      meta: { status: 'idle', nativeId: THREAD, cleanup: 'unconfirmed', leftoverPid: dead },
    })
    const staleStarting = await staleLeftover.until('starting', (meta) => meta.workerPid === staleLeftover.worker.pid)
    assert.partialDeepStrictEqual(staleStarting, { status: 'starting', cleanup: null, leftoverPid: null })

    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')
    t.after(() => {
      try {
        process.kill(livePid)
      } catch {
        // Already exited.
      }
    })
    const preserved = launch(t, {
      codex: { initializeAfterMs: 800 },
      meta: { status: 'idle', nativeId: THREAD, cleanup: 'unconfirmed', leftoverPid: livePid },
    })
    const preservedStarting = await preserved.until('starting', (meta) => meta.workerPid === preserved.worker.pid)
    assert.partialDeepStrictEqual(preservedStarting, {
      status: 'starting',
      cleanup: 'unconfirmed',
      leftoverPid: livePid,
    })
    const preservedIdle = await preserved.until(
      'idle',
      (meta) => meta.workerPid === preserved.worker.pid && meta.status === 'idle',
    )
    assert.partialDeepStrictEqual(preservedIdle, { cleanup: 'unconfirmed', leftoverPid: livePid })

    await call(preservedIdle, 'stop', {})
    assert.equal(await within(preserved.exited, 10_000, 'still running'), 0)
    assert.partialDeepStrictEqual(readMeta(preserved.id), {
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: livePid,
      workerPid: null,
      port: null,
      token: null,
    })
  },
)

test(
  'spawning a second worker while one is live and running exits non-zero without touching meta or events',
  opts,
  async (t) => {
    const rig = launch(t, { codex: { reply: 'Still working.', replyAfterMs: 15_000 } })
    const ready = await rig.until('idle', (meta) => meta.status === 'idle')
    await call<SendReply>(ready, 'send', { text: 'Hold the turn.' })
    const runningMeta = await rig.until('running', (meta) => meta.status === 'running')
    const eventsBefore = readEvents(rig.id)

    const duplicate = spawn(process.execPath, [workerScript, rig.id], {
      env: rig.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    const duplicateExited = once(duplicate, 'exit').then(([code]) => code as number | null)
    t.after(async () => {
      if (duplicate.exitCode === null && duplicate.signalCode === null) killTree(duplicate.pid)
      await within(duplicateExited, 5_000, undefined)
    })

    const code = await within(duplicateExited, 10_000, 'still running')
    assert.ok(typeof code === 'number' && code !== 0, `expected non-zero exit code, got ${String(code)}`)

    const afterMeta = readMeta(rig.id) ?? assert.fail('meta.json disappeared')
    assert.deepEqual(
      {
        workerPid: afterMeta.workerPid,
        port: afterMeta.port,
        token: afterMeta.token,
        status: afterMeta.status,
      },
      {
        workerPid: runningMeta.workerPid,
        port: runningMeta.port,
        token: runningMeta.token,
        status: 'running',
      },
    )
    assert.deepEqual(
      readEvents(rig.id).filter((event) => event.type === 'turn_end'),
      [],
    )
    assert.deepEqual(readEvents(rig.id), eventsBefore)
  },
)

test(
  'reconcile deletes leftover tmp-* directories on startup when no live leftoverPid exists, and leaves them when one is alive',
  opts,
  async (t) => {
    const cleanRig = launch(t, {
      meta: { status: 'idle', nativeId: THREAD, cleanup: null, leftoverPid: null },
      beforeSpawn: (id) => {
        const tmp = join(sessionDir(id), 'tmp-old-scratch')
        mkdirSync(tmp, { recursive: true })
        writeFileSync(join(tmp, 'probe.txt'), 'stale')
        mkdirSync(join(sessionDir(id), 'keep-dir'), { recursive: true })
      },
    })
    await cleanRig.until('idle', (meta) => meta.workerPid === cleanRig.worker.pid && meta.status === 'idle')
    assert.equal(
      existsSync(join(sessionDir(cleanRig.id), 'tmp-old-scratch')),
      false,
      'stale tmp-* dir should be removed',
    )
    assert.equal(existsSync(join(sessionDir(cleanRig.id), 'keep-dir')), true, 'non-tmp directory must remain')

    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const livePid = sleeper.pid ?? assert.fail('The sleeper process did not start.')
    t.after(() => {
      try {
        process.kill(livePid)
      } catch {}
    })

    const liveRig = launch(t, {
      meta: { status: 'idle', nativeId: THREAD, cleanup: 'unconfirmed', leftoverPid: livePid },
      beforeSpawn: (id) => {
        const tmp = join(sessionDir(id), 'tmp-live-scratch')
        mkdirSync(tmp, { recursive: true })
        writeFileSync(join(tmp, 'in-use.txt'), 'active')
      },
    })
    await liveRig.until('idle', (meta) => meta.workerPid === liveRig.worker.pid && meta.status === 'idle')
    assert.equal(
      existsSync(join(sessionDir(liveRig.id), 'tmp-live-scratch')),
      true,
      'tmp-* dir must stay untouched while a live leftoverPid exists',
    )
  },
)

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Setup {
  agent?: 'codex' | 'agy'
  meta?: Partial<Meta>
  events?: { type: string; [field: string]: unknown }[]
  codex?: FakeCodexOptions | false
  beforeSpawn?: (id: string) => void
}

function launch(t: TestContext, setup: Setup = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sidelit-worker-run-')))
  const cwd = join(dir, 'project')
  const bin = join(dir, 'bin')
  const userHome = join(dir, 'user-home')
  mkdirSync(cwd)
  mkdirSync(bin)
  mkdirSync(userHome)
  const agent = setup.agent ?? 'codex'
  const codex = agent === 'codex' && setup.codex !== false ? installFakeCodex(bin, setup.codex) : undefined
  if (agent === 'agy') installFakeAgy(bin)
  const path = agent === 'agy' || codex ? `${bin}${delimiter}${dirname(process.execPath)}` : bin

  const id = newSessionId(agent)
  const now = new Date().toISOString()
  mkdirSync(sessionDir(id), { recursive: true })
  writeMeta({
    v: 4,
    id,
    agent,
    cwd,
    title: null,
    owner: null,
    nativeId: null,
    model: agent === 'agy' ? 'gemini-4-neon' : 'gpt-test',
    effort: 'high',
    permission: 'readonly',
    status: 'starting',
    turn: 0,
    lastTurn: null,
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: now,
    updatedAt: now,
    workerPid: null,
    port: null,
    token: null,
    ...setup.meta,
  })
  for (const [index, event] of (setup.events ?? []).entries())
    appendEvent(id, { seq: index + 1, ts: now, turn: 1, ...event })
  setup.beforeSpawn?.(id)

  const own = new Set(['PATH', 'SIDELIT_HOME', 'SIDELIT_SESSION', 'HOME', 'USERPROFILE'])
  const inherited = Object.entries(process.env).filter(([name]) => !own.has(name.toUpperCase()))
  const env = {
    ...Object.fromEntries(inherited),
    PATH: path,
    SIDELIT_HOME: home,
    HOME: userHome,
    USERPROFILE: userHome,
  }
  const worker = spawn(process.execPath, [workerScript, id], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  worker.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const exited = once(worker, 'exit').then(([code]) => code as number | null)
  const running = () => worker.exitCode === null && worker.signalCode === null

  t.after(async () => {
    const meta = running() ? readMeta(id) : null
    if (meta?.port)
      await within(
        call(meta, 'stop', {}).catch(() => {}),
        10_000,
        undefined,
      )
    await within(exited, 5_000, undefined)
    if (running()) killTree(worker.pid)
    await within(exited, 5_000, undefined)
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  return {
    id,
    env,
    worker,
    codex,
    exited,
    stderr: () => stderr,
    async until(what: string, ok: (meta: Meta) => boolean): Promise<Meta> {
      const deadline = Date.now() + 20_000
      while (true) {
        const gone = !running()
        const meta = readMeta(id) ?? assert.fail(`The record of ${id} is gone.`)
        if (ok(meta)) return meta
        if (gone || Date.now() > deadline) {
          const why = gone ? `The worker exited with ${worker.exitCode}` : 'Timed out'
          assert.fail(`${why} before ${what}.\nmeta.json: ${JSON.stringify(meta)}\nstderr: ${stderr}`)
        }
        await delay(20)
      }
    },
  }
}

function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return Promise.race([promise, delay(ms, fallback, { ref: false })])
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

function installFakeAgy(bin: string): void {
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
  const script = join(bin, 'fake-agy.mjs')
  writeFileSync(join(bin, 'agy.cmd'), shim)
  copyFileSync(join(import.meta.dirname, 'fixtures', 'fake-codex.mjs'), script)
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(join(bin, 'agy'), 0o755)
  const configOptions = [
    {
      id: 'model',
      name: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [{ value: 'gemini-4-neon', name: 'gemini-4-neon' }],
    },
    {
      id: 'thinking_level',
      name: 'thinking_level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'high' }],
    },
    {
      id: 'mode',
      name: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [{ value: 'default', name: 'default' }],
    },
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
              agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
              agentInfo: { name: 'antigravity-acp', version: '1.5.25' },
            },
          },
        ],
      ],
    },
    { on: { method: 'session/new' }, write: [[{ id: '$id', result: { sessionId: 'agy-1', configOptions } }]] },
    { on: { method: 'session/resume' }, write: [[{ id: '$id', result: { configOptions } }]] },
    { on: { method: 'session/set_config_option' }, write: [[{ id: '$id', result: { configOptions } }]] },
    { on: { method: 'session/cancel' }, write: [[{ id: '$id', result: { stopReason: 'cancelled' } }]] },
  ]
  const player = join(import.meta.dirname, '..', 'protocol', 'fixtures', 'scripted-cli.mjs')
  writeFileSync(
    join(bin, 'script.json'),
    JSON.stringify({ jsonrpc: true, player, log: join(bin, 'log.jsonl'), env: [], rules }),
  )
}
