// Contract tests for sidelit.mjs clean CLI behavior, validation, dry-run, nested guard, and deleted-session send race.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  claimLock,
  isPidAlive,
  type Meta,
  newSessionId,
  sessionDir,
  writeMeta,
} from '../../sidelit/scripts/host/store.ts'
import {
  deadPid,
  expectErr,
  expectJsonErr,
  expectJsonOk,
  expectOk,
  isolatedHome,
  nodeOnlyDir,
  runCli,
} from '../helpers/cli.ts'

const OPTS = { timeout: 60_000 }
const DAY_MS = 86_400_000
const T0 = '2026-12-10T09:00:00.000Z'

interface CleanSkipped {
  id: string
  reason: string
  pid?: number
}

interface CleanJsonResult {
  days: number
  dryRun: boolean
  removed: string[]
  skipped: CleanSkipped[]
  next: string
}

const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString()

function buildMeta(id: string, cwd: string, more: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id,
    agent: 'codex',
    cwd,
    title: null,
    owner: null,
    nativeId: 'thread-9',
    model: 'gpt-6.3-astra',
    effort: 'high',
    observed: null,
    permission: 'write',
    status: 'idle',
    turn: 1,
    lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T0, tools: 0 },
    stallAfterSec: null,
    cleanup: null,
    leftoverPid: null,
    createdAt: T0,
    updatedAt: T0,
    workerPid: null,
    port: null,
    token: null,
    ...more,
  }
}

function treeSnapshot(root: string): Record<string, string> {
  if (!fs.existsSync(root)) return {}
  const entries: Record<string, string> = {}
  const walk = (dir: string, rel: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = join(dir, name)
      const key = rel ? `${rel}/${name}` : name
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) entries[key] = `symlink:${fs.readlinkSync(full)}`
      else if (stat.isDirectory()) {
        entries[key] = 'dir'
        walk(full, key)
      } else entries[key] = `file:${fs.readFileSync(full, 'utf8')}`
    }
  }
  walk(root, '')
  return entries
}

function rig(t: TestContext) {
  const { home, sessions, onCleanup } = isolatedHome(t, 'sidelit-clean-cli-')
  const project = join(home, 'project')
  fs.mkdirSync(project)
  const children = new Set<ChildProcess>()
  onCleanup(() => {
    for (const child of children) if (child.exitCode === null) child.kill()
  })

  const run = (args: string[], extraEnv?: Record<string, string>) =>
    runCli(args, {
      cwd: home,
      env: { PATH: nodeOnlyDir(), SIDELIT_HOME: home, ...extraEnv },
      timeoutMs: 45_000,
      track: children,
    })

  return {
    home,
    sessions,
    project,
    onCleanup,
    run,
    stage(more: Partial<Meta> = {}): Meta {
      const record = buildMeta(more.id ?? newSessionId('codex'), project, more)
      writeMeta(record)
      return record
    },
  }
}

test(
  'clean --dry-run reports dryRun=true and would_remove in text and removed list in --json without touching disk',
  OPTS,
  async (t) => {
    const { home, run, stage } = rig(t)
    const gonePid = deadPid()

    const oldIdle = stage({ status: 'idle', updatedAt: daysAgo(45) })
    const oldDeadRunning = stage({
      status: 'running',
      workerPid: gonePid,
      port: 1,
      token: 'd'.repeat(32),
      updatedAt: daysAgo(45),
    })
    const recent = stage({ status: 'idle', updatedAt: daysAgo(2) })
    const before = treeSnapshot(home)

    const textLines = expectOk(await run(['clean', '--dry-run']))
    const text = textLines.join('\n')
    assert.match(text, /\bdryRun=true\b/, text)
    assert.match(text, /\bwould_remove\b/, text)
    assert.ok(text.includes(oldIdle.id), text)
    assert.ok(text.includes(oldDeadRunning.id), text)
    assert.deepEqual(treeSnapshot(home), before, 'clean --dry-run (text) must not delete files or create locks')

    const json = expectJsonOk<CleanJsonResult>(await run(['clean', '--dry-run', '--json']), ['clean', '--dry-run'])
    assert.equal(json.result.days, 30)
    assert.equal(json.result.dryRun, true)
    assert.deepEqual([...json.result.removed].sort(), [oldIdle.id, oldDeadRunning.id].sort())
    assert.equal(json.result.skipped.find((s) => s.id === recent.id)?.reason, 'recent')
    assert.equal(typeof json.result.next, 'string')
    assert.deepEqual(treeSnapshot(home), before, 'clean --dry-run (--json) must not delete files or create locks')
  },
)

test(
  'clean removes eligible sessions, preserves unsafe ones with exact reasons, and points next to doctor when unconfirmed',
  OPTS,
  async (t) => {
    const { sessions, onCleanup, run, stage } = rig(t)
    const gonePid = deadPid()

    const oldIdle = stage({ status: 'idle', updatedAt: daysAgo(45) })
    const oldDeadRunning = stage({
      status: 'running',
      workerPid: gonePid,
      port: 1,
      token: 'd'.repeat(32),
      updatedAt: daysAgo(45),
    })
    const recent = stage({ status: 'idle', updatedAt: daysAgo(2) })
    const active = stage({ status: 'running', workerPid: process.pid, updatedAt: daysAgo(45) })
    const unconfirmedLive = stage({
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: process.pid,
      updatedAt: daysAgo(45),
    })
    const unconfirmedDead = stage({
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: gonePid,
      updatedAt: daysAgo(45),
    })
    const unconfirmedNull = stage({
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: null,
      updatedAt: daysAgo(45),
    })
    const busy = stage({ status: 'idle', updatedAt: daysAgo(45) })
    const releaseBusy = claimLock(busy.id, 'launch') ?? assert.fail('Failed to hold launch lock for busy test.')
    onCleanup(() => releaseBusy())

    const corruptId = 'codex-corrupt2'
    fs.mkdirSync(join(sessions, corruptId), { recursive: true })
    fs.writeFileSync(join(sessions, corruptId, 'meta.json'), '{"v":4,')

    const json = expectJsonOk<CleanJsonResult>(await run(['clean', '--json']), ['clean', '--json'])
    assert.equal(json.result.days, 30)
    assert.equal(json.result.dryRun, false)
    assert.deepEqual(
      [...json.result.removed].sort(),
      [oldIdle.id, oldDeadRunning.id, unconfirmedDead.id, unconfirmedNull.id].sort(),
    )

    assert.equal(json.result.skipped.find((s) => s.id === recent.id)?.reason, 'recent')
    assert.equal(json.result.skipped.find((s) => s.id === active.id)?.reason, 'active')
    assert.equal(json.result.skipped.find((s) => s.id === busy.id)?.reason, 'busy')
    assert.equal(json.result.skipped.find((s) => s.id === corruptId)?.reason, 'invalid')

    const liveSkip = json.result.skipped.find((s) => s.id === unconfirmedLive.id)
    assert.equal(liveSkip?.reason, 'unconfirmed')
    assert.equal(liveSkip?.pid, process.pid)

    assert.match(json.result.next, /\bdoctor\b/, `next should point to doctor: ${json.result.next}`)

    for (const id of [oldIdle.id, oldDeadRunning.id, unconfirmedDead.id, unconfirmedNull.id]) {
      assert.equal(fs.existsSync(sessionDir(id)), false, `${id} should be deleted`)
    }
    for (const id of [recent.id, active.id, unconfirmedLive.id, busy.id, corruptId]) {
      assert.equal(fs.existsSync(join(sessions, id)), true, `${id} must remain on disk`)
    }

    // Text mode with --days <n>: live unconfirmed leftover points next to doctor while null leftover is removed.
    const textRig = rig(t)
    const removableBy7 = textRig.stage({ status: 'idle', updatedAt: daysAgo(10) })
    const removableNullUnconfirmed = textRig.stage({
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: null,
      updatedAt: daysAgo(10),
    })
    const keptUnconfirmed = textRig.stage({
      status: 'idle',
      cleanup: 'unconfirmed',
      leftoverPid: process.pid,
      updatedAt: daysAgo(10),
    })
    const textOut = expectOk(await textRig.run(['clean', '--days', '7']))
    assert.match(textOut.at(-1) ?? '', /\bdoctor\b/, textOut.join('\n'))
    assert.equal(fs.existsSync(join(textRig.sessions, removableBy7.id)), false)
    assert.equal(fs.existsSync(join(textRig.sessions, removableNullUnconfirmed.id)), false)
    assert.equal(fs.existsSync(join(textRig.sessions, keptUnconfirmed.id)), true)
  },
)

test('clean rejects invalid --days values and positional arguments with code=usage', OPTS, async (t) => {
  const { run, stage } = rig(t)
  const old = stage({ status: 'idle', updatedAt: daysAgo(60) })

  const badCalls = [
    ['clean', '--days', '0'],
    ['clean', '--days', '-5'],
    ['clean', '--days', '1.5'],
    ['clean', '--days', 'abc'],
    ['clean', 'codex-1234abcd'],
    ['clean', '--unknown'],
  ]
  for (const args of badCalls) {
    expectErr(await run(args), 'usage')
    const json = expectJsonErr(await run([...args, '--json']), args)
    assert.equal(json.error.code, 'usage')
  }
  assert.equal(fs.existsSync(sessionDir(old.id)), true, 'usage errors must not delete sessions')
})

test('sidelit.mjs clean fails with code=nested inside a sub-session without deleting sessions', OPTS, async (t) => {
  const { run, stage } = rig(t)
  const expired = stage({ id: 'codex-0000nest', status: 'idle', updatedAt: daysAgo(90) })
  const env = { SIDELIT_SESSION: 'codex-12345678' }

  expectErr(await run(['clean'], env), 'nested')

  const json = expectJsonErr(await run(['clean', '--json'], env), ['clean', '--json'])
  assert.equal(json.error.code, 'nested')

  assert.equal(fs.existsSync(sessionDir(expired.id)), true, 'nested error must not delete expired sessions')
})

test(
  'send fails cleanly with not_found and does not recreate sessions/<id> when cleaned before or during relaunch',
  OPTS,
  async (t) => {
    const { onCleanup, run, stage } = rig(t)

    // Case 1: Session is cleaned right before send runs.
    const before = stage({ status: 'idle', updatedAt: daysAgo(60) })
    expectJsonOk<CleanJsonResult>(await run(['clean', '--days', '30', '--json']), ['clean', '--days', '30'])
    assert.equal(fs.existsSync(sessionDir(before.id)), false)

    const beforeJson = expectJsonErr(await run(['send', before.id, '--prompt', 'Follow up.', '--json']))
    assert.equal(beforeJson.error.code, 'not_found')
    assert.equal(fs.existsSync(sessionDir(before.id)), false, 'send must not recreate a deleted session directory')

    expectErr(await run(['send', before.id, '--prompt', 'Follow up.']), 'not_found')
    assert.equal(fs.existsSync(sessionDir(before.id)), false, 'send (text) must not recreate a deleted session dir')

    // Case 2: Session is cleaned mid-send right before send enters its relaunch path (TOCTOU race).
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const sleeperPid = sleeper.pid ?? assert.fail('Sleeper process did not start.')
    onCleanup(() => {
      try {
        sleeper.kill()
      } catch {}
    })

    let raceTriggered = false
    let raceError: unknown = null
    let raceId = ''
    const server = createServer(async (req, res) => {
      raceTriggered = true
      req.resume()
      try {
        sleeper.kill()
        if (sleeper.exitCode === null && sleeper.signalCode === null) await once(sleeper, 'exit')
        const deadline = Date.now() + 5_000
        while (isPidAlive(sleeperPid) && Date.now() < deadline) await delay(20)

        // Clean removes the now-inactive expired session while send is waiting on POST /send.
        const cleaned = expectJsonOk<CleanJsonResult>(await run(['clean', '--days', '30', '--json']))
        assert.deepEqual(cleaned.result.removed, [raceId])
        assert.equal(fs.existsSync(sessionDir(raceId)), false)
      } catch (err) {
        raceError = err
      } finally {
        // Report unreachable so send falls through to withLaunchLock -> load(raceId) -> not_found.
        res
          .writeHead(409, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'unreachable', message: 'Worker exiting.' } }), () => server.close())
      }
    })
    onCleanup(() => server.close())
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const port = (server.address() as AddressInfo).port

    const raced = stage({
      status: 'idle',
      updatedAt: daysAgo(60),
      workerPid: sleeperPid,
      port,
      token: 'a'.repeat(32),
    })
    raceId = raced.id

    const sendRes = expectJsonErr(await run(['send', raceId, '--prompt', 'Continue after clean.', '--json']))
    if (raceError) throw raceError
    assert.equal(raceTriggered, true, 'expected send to hit the control server before falling through to relaunch')
    assert.equal(sendRes.error.code, 'not_found')
    assert.equal(
      fs.existsSync(sessionDir(raceId)),
      false,
      'send relaunch after concurrent clean must not recreate an empty zombie session directory',
    )
  },
)
