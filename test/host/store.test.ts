// Session persistence on disk: atomic writes, v4 reads, event log repair, derived view, and session listing.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import type { Live, Meta } from '../../sidelit/scripts/host/store.ts'
import { deadPid, isolatedHome } from '../helpers/cli.ts'

const home = fs.mkdtempSync(join(tmpdir(), 'sidelit-store-'))
process.env.SIDELIT_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { cleanSessions } = await import('../../sidelit/scripts/host/clean.ts')
const {
  appendEvent,
  claimLock,
  createSession,
  homeDir,
  isLocked,
  listMetas,
  readEvents,
  readLive,
  readMeta,
  repairEventLog,
  sessionDir,
  sessionsRoot,
  writeMeta,
} = await import('../../sidelit/scripts/host/store.ts')
const { viewOf } = await import('../../sidelit/scripts/host/view.ts')

const DAY_MS = 86_400_000
const T0 = '2026-12-10T09:00:00.000Z'
const NOW = Date.parse('2026-12-10T10:00:00.000Z')
const CLEAN_NOW = Date.parse('2026-12-25T12:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

function meta(id: string, more: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id,
    agent: 'codex',
    cwd: home,
    title: null,
    owner: null,
    nativeId: null,
    model: 'gpt-6.3-astra',
    effort: 'high',
    permission: 'readonly',
    status: 'idle',
    turn: 0,
    lastTurn: null,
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

function session(id: string, more: Partial<Meta> = {}): Meta {
  const written = meta(id, more)
  writeMeta(written)
  return written
}

const temporaryFiles = (id: string) => fs.readdirSync(sessionDir(id)).filter((name) => name.endsWith('.tmp'))

function fields(actual: object, expected: Record<string, unknown>) {
  const named = Object.keys(expected).map((key) => [key, (actual as Record<string, unknown>)[key]])
  assert.deepEqual(Object.fromEntries(named), expected)
}

test('a v4 meta written to disk reads back the same with no temporary file left behind', () => {
  const id = 'codex-0000aaa1'
  const written = meta(id, {
    title: '[ShortVideo] Concurrency review',
    owner: 'thread-1',
    nativeId: 'thread-native-1',
    permission: 'write',
    turn: 2,
    lastTurn: {
      n: 2,
      outcome: 'done',
      startedAt: T0,
      endedAt: '2026-12-10T09:03:00.000Z',
      model: 'gpt-6.3-astra',
      effort: 'high',
      tools: 3,
      usage: {
        inputTokens: 1200,
        cachedInputTokens: 800,
        cacheWriteInputTokens: 200,
        cacheWrite1hInputTokens: 150,
        outputTokens: 300,
        costUsd: 0.0425,
      },
    },
    stallAfterSec: 300,
    cleanup: 'unconfirmed',
    leftoverPid: 9876,
    workerPid: 1234,
    port: 50123,
    token: 'a'.repeat(32),
  })
  const expected = structuredClone(written)
  writeMeta(written)
  assert.deepEqual(readMeta(id), expected)
  assert.deepEqual(temporaryFiles(id), [])
})

test('a transiently refused rename still lands; a permanent refusal throws, keeps the old meta, and removes temp files', (t) => {
  const id = 'codex-0000aaa2'
  session(id)
  const rename = fs.renameSync
  let refusals = 2
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (refusals-- > 0)
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' })
    rename(from, to)
  })
  const second = meta(id, { turn: 1, status: 'running', lastTurn: { n: 1, startedAt: T0, tools: 0 } })
  writeMeta(second)
  assert.deepEqual(readMeta(id), second)
  assert.deepEqual(temporaryFiles(id), [])

  refusals = Number.POSITIVE_INFINITY
  assert.throws(() => writeMeta(meta(id, { turn: 2, status: 'running', lastTurn: { n: 2, startedAt: T0, tools: 0 } })))
  assert.deepEqual(readMeta(id), second)
  assert.deepEqual(temporaryFiles(id), [])
})

test('a torn last line of the event log is skipped by readEvents and truncated by repairEventLog', () => {
  const id = 'codex-0000aaa3'
  session(id, { turn: 1 })
  const records = [
    { seq: 1, ts: T0, turn: 1, type: 'input', text: 'Review the diff.' },
    { seq: 2, ts: T0, turn: 1, type: 'text', text: 'Looks fine.' },
  ]
  for (const record of records) appendEvent(id, record)
  const file = join(sessionDir(id), 'events.jsonl')
  const whole = fs.readFileSync(file, 'utf8')
  fs.appendFileSync(file, '{"seq":3,"ts":"2026-12-10T09:00:09.000Z","tu')

  assert.deepEqual(readEvents(id), records)
  assert.equal(fs.readFileSync(file, 'utf8'), `${whole}{"seq":3,"ts":"2026-12-10T09:00:09.000Z","tu`)
  assert.equal(repairEventLog(id), 2)
  assert.equal(fs.readFileSync(file, 'utf8'), whole)
})

test('repairEventLog ignores trailing blank lines and truncates newline-terminated corrupt JSON back to the last valid numeric seq', () => {
  const id = 'codex-0000aaa6'
  session(id, { turn: 1 })
  const records = [
    { seq: 1, ts: T0, turn: 1, type: 'input', text: 'Review the diff.' },
    { seq: 2, ts: T0, turn: 1, type: 'text', text: 'Looks fine.' },
  ]
  for (const record of records) appendEvent(id, record)
  const file = join(sessionDir(id), 'events.jsonl')
  const whole = fs.readFileSync(file, 'utf8')

  fs.appendFileSync(file, '\n\n   \n')
  assert.equal(repairEventLog(id), 2)
  assert.deepEqual(readEvents(id), records)

  fs.writeFileSync(file, `${whole}{"seq":3,"ts":"2026-12-10T09:00:09.000Z","broken\n\n`)
  assert.equal(repairEventLog(id), 2)
  assert.equal(fs.readFileSync(file, 'utf8'), whole)
  assert.deepEqual(readEvents(id), records)

  fs.writeFileSync(file, `${whole}{"seq":"not-a-number","type":"text"}\n`)
  assert.equal(repairEventLog(id), 2)
  assert.equal(fs.readFileSync(file, 'utf8'), whole)
  assert.deepEqual(readEvents(id), records)
})

test('readMeta returns null when missing or not v4, and throws error on unparsable JSON', () => {
  const bare = 'codex-0000aaa4'
  fs.mkdirSync(sessionDir(bare), { recursive: true })
  assert.equal(readMeta(bare), null)

  for (const [i, content] of ['null', '42', '"meta"', JSON.stringify({ ...meta('codex-0000v3'), v: 3 })].entries()) {
    const id = `codex-0000bad${i}`
    fs.mkdirSync(sessionDir(id), { recursive: true })
    fs.writeFileSync(join(sessionDir(id), 'meta.json'), content)
    assert.equal(readMeta(id), null, content)
  }

  const torn = 'codex-0000aaa5'
  fs.mkdirSync(sessionDir(torn), { recursive: true })
  fs.writeFileSync(join(sessionDir(torn), 'meta.json'), '{"v":4,"id":"codex-0000aaa5","agent":')
  assert.throws(() => readMeta(torn), { code: 'error' })
})

test('viewOf reports a dead worker as interrupted after a turn, or crashed before turn 1, without mutating meta', () => {
  const live: Live = {
    turn: 3,
    lastFrameAt: iso(NOW - 2_000),
    lastProgressAt: iso(NOW - 2_000),
    runningTools: 1,
    preview: 'Half a reply',
    thinking: 'Checking',
  }
  for (const status of ['starting', 'running'] as const) {
    const dead = meta('codex-0000dead', {
      status,
      turn: 3,
      lastTurn: { n: 3, startedAt: iso(NOW - 60_000), tools: 1 },
      stallAfterSec: 300,
      workerPid: 4242,
      port: 50123,
      token: 'b'.repeat(32),
    })
    const before = structuredClone(dead)
    const view = viewOf(dead, live, false, NOW)
    fields(view, {
      status: 'idle',
      stalled: undefined,
      quietSec: undefined,
      noProgressSec: undefined,
      runningTools: undefined,
      preview: undefined,
      thinking: undefined,
    })
    assert.ok(view.lastTurn, status)
    fields(view.lastTurn, { n: 3, outcome: 'interrupted', hint: 'Check the session before continuing.' })
    assert.deepEqual(dead, before)
  }

  const unborn = viewOf(meta('codex-0000born', { status: 'starting', workerPid: 4243 }), null, false, NOW)
  assert.equal(unborn.status, 'idle')
  assert.ok(unborn.lastTurn)
  fields(unborn.lastTurn, { n: 0, outcome: 'error', kind: 'crashed', hint: 'Start a new session.' })
})

test('viewOf preserves an already-completed lastTurn when a starting relaunch worker dies', () => {
  const completed: NonNullable<Meta['lastTurn']> = {
    n: 2,
    outcome: 'done',
    startedAt: T0,
    endedAt: iso(NOW - 60_000),
    tools: 3,
  }
  const relaunch = meta('codex-0000rela', {
    status: 'starting',
    turn: 2,
    lastTurn: completed,
    workerPid: 4244,
    port: 50124,
    token: 'd'.repeat(32),
  })
  const before = structuredClone(relaunch)
  const view = viewOf(relaunch, null, false, NOW)
  assert.equal(view.status, 'idle')
  assert.deepEqual(view.lastTurn, completed)
  assert.deepEqual(relaunch, before)
})

test('a running session is stalled only when noProgressSec exceeds stallAfterSec and no tool is running', () => {
  const running = meta('codex-0000slow', {
    status: 'running',
    turn: 2,
    lastTurn: { n: 2, startedAt: iso(NOW - 600_000), tools: 4 },
    stallAfterSec: 300,
    workerPid: 4242,
    port: 50123,
    token: 'c'.repeat(32),
  })
  const live: Live = {
    turn: 2,
    lastFrameAt: iso(NOW - 10_500),
    lastProgressAt: iso(NOW - 301_000),
    runningTools: 0,
    preview: 'Half a reply',
    thinking: 'Checking the cancel path',
  }
  fields(viewOf(running, live, true, NOW), {
    status: 'running',
    stalled: true,
    quietSec: 10,
    noProgressSec: 301,
    runningTools: 0,
    preview: 'Half a reply',
    thinking: 'Checking the cancel path',
  })

  const busy = viewOf(running, { ...live, runningTools: 1 }, true, NOW)
  fields(busy, { runningTools: 1, noProgressSec: 301 })
  assert.notEqual(busy.stalled, true)

  const notStalled = (m: Meta, l: Live | null, alive = true) => assert.notEqual(viewOf(m, l, alive, NOW).stalled, true)
  notStalled(running, { ...live, lastProgressAt: iso(NOW - 300_000) })
  notStalled({ ...running, stallAfterSec: null }, live)
  notStalled(running, { ...live, turn: 1 })
  notStalled(running, null)
  notStalled(running, live, false)
})

test('sessionDir rejects path traversal ids with usage', () => {
  assert.equal(sessionDir('codex-0000aaaa'), join(home, 'sessions', 'codex-0000aaaa'))
  for (const id of ['../outside', '..\\outside', 'codex/0000aaaa', 'codex\\0000aaaa', '..', '....']) {
    assert.throws(() => sessionDir(id), { code: 'usage' }, id)
  }
})

test('listMetas skips non-directories, unreadable records, and non-v4 sessions', (t) => {
  const other = fs.mkdtempSync(join(home, 'list-'))
  process.env.SIDELIT_HOME = other
  t.after(() => {
    process.env.SIDELIT_HOME = home
  })
  const id = 'codex-0000list'
  session(id)
  const sessions = join(other, 'sessions')
  fs.writeFileSync(join(sessions, 'notes.txt'), 'not a session')
  fs.mkdirSync(join(sessions, 'codex-0000bare'))
  fs.mkdirSync(join(sessions, 'codex-0000old3'))
  fs.writeFileSync(join(sessions, 'codex-0000old3', 'meta.json'), JSON.stringify({ ...meta('codex-0000old3'), v: 3 }))
  fs.mkdirSync(join(sessions, 'codex-0000torn'))
  fs.writeFileSync(join(sessions, 'codex-0000torn', 'meta.json'), '{"v":4,')

  assert.deepEqual(
    listMetas().map((m) => m.id),
    [id],
  )
})

test('claimLock succeeds once, rejects while held by a live pid, cleans up on release, and reclaims stale locks', () => {
  const id = 'codex-0000lock'
  session(id)
  const lockDir = join(sessionsRoot(), `${id}.launch.lock`)

  const release = claimLock(id, 'launch')
  assert.ok(release, 'first claim should succeed')
  assert.equal(fs.statSync(lockDir).isDirectory(), true)
  const [token] = fs.readdirSync(lockDir)
  assert.ok(token, 'lock directory should contain an owner token file')
  assert.equal(claimLock(id, 'launch'), null, 'lock held by a live pid should not be reclaimed')

  release()
  assert.equal(fs.existsSync(lockDir), false, 'release should remove the lock directory')

  const dead = deadPid()
  fs.mkdirSync(lockDir)
  fs.writeFileSync(join(lockDir, token.replace(String(process.pid), String(dead))), '')

  const reclaimed = claimLock(id, 'launch')
  assert.ok(reclaimed, 'lock held by a dead pid should be reclaimed')
  assert.equal(claimLock(id, 'launch'), null)
  reclaimed()
  assert.equal(fs.existsSync(lockDir), false)
})

test('claimLock recovers on the first attempt from a stale lock directory with dead token or aged empty dir', () => {
  const id = 'codex-0000recl'
  session(id)
  const lockDir = join(sessionsRoot(), `${id}.launch.lock`)

  const initial = claimLock(id, 'launch')
  assert.ok(initial)
  const [token] = fs.readdirSync(lockDir)
  assert.ok(token)
  initial()

  const deadHolder = deadPid()
  fs.mkdirSync(lockDir)
  fs.writeFileSync(join(lockDir, token.replace(String(process.pid), String(deadHolder))), '')

  const recovered = claimLock(id, 'launch')
  assert.ok(recovered, 'first claimLock should recover when lock directory holds a dead token')
  assert.equal(fs.statSync(lockDir).isDirectory(), true)
  assert.equal(claimLock(id, 'launch'), null, 'recovered lock should reject concurrent claims')
  recovered()
  assert.equal(fs.existsSync(lockDir), false)

  // Aged empty lock directory (> 5s old) is also reclaimed safely on the first attempt.
  fs.mkdirSync(lockDir)
  const oldTime = new Date(Date.now() - 10_000)
  fs.utimesSync(lockDir, oldTime, oldTime)
  const reclaimedEmpty = claimLock(id, 'launch')
  assert.ok(reclaimedEmpty, 'aged empty lock directory should be reclaimed')
  assert.equal(claimLock(id, 'launch'), null)
  reclaimedEmpty()
  assert.equal(fs.existsSync(lockDir), false)
})

test('claimLock reclaims a worker lock held by a live pid only when deadHolder matches that holder', (t) => {
  const id = 'codex-0000recy'
  session(id)
  const lockFile = join(sessionDir(id), 'worker.lock')

  const initial = claimLock(id, 'worker')
  assert.ok(initial, 'initial worker lock claim should succeed')
  assert.equal(fs.existsSync(lockFile), true)

  const dead = deadPid()

  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const otherLivePid = liveChild.pid ?? assert.fail('The process did not start.')
  t.after(async () => {
    liveChild.kill()
    if (liveChild.exitCode === null && liveChild.signalCode === null) await once(liveChild, 'exit')
  })

  assert.equal(claimLock(id, 'worker', dead), null, 'mismatched dead pid must not reclaim')
  assert.equal(claimLock(id, 'worker', otherLivePid), null, 'mismatched live pid must not reclaim')

  const reclaimed = claimLock(id, 'worker', process.pid)
  assert.ok(reclaimed, 'matching deadHolder should reclaim the worker lock')
  assert.equal(fs.existsSync(lockFile), true)
  assert.equal(claimLock(id, 'worker'), null, 'reclaimed lock remains held against normal claims')

  reclaimed()
  assert.equal(fs.existsSync(lockFile), false)
})

test('claimLock(id, "worker") returns null without creating sessionDir(id) when sessionDir does not exist', (t) => {
  const { sessions } = isolatedHome(t, 'sidelit-store-lock-')
  const missingFirst = 'codex-0000miss'
  assert.equal(fs.existsSync(sessionDir(missingFirst)), false)
  assert.equal(claimLock(missingFirst, 'worker'), null)
  assert.equal(fs.existsSync(sessionDir(missingFirst)), false)

  fs.mkdirSync(sessions, { recursive: true })
  const missingSecond = 'codex-0000mis2'
  assert.equal(fs.existsSync(sessionDir(missingSecond)), false)
  assert.equal(claimLock(missingSecond, 'worker'), null)
  assert.equal(fs.existsSync(sessionDir(missingSecond)), false)
})

test('isLocked reflects launch lock state and cleanSessions dryRun skips launch-locked sessions as busy', async (t) => {
  const { home: testHome, onCleanup } = isolatedHome(t, 'sidelit-store-lock-')
  const id = 'codex-0000busy'
  writeMeta(meta(id, { cwd: testHome, status: 'idle', updatedAt: iso(CLEAN_NOW - 10 * DAY_MS) }))

  assert.equal(isLocked(id, 'launch'), false)
  const release = claimLock(id, 'launch')
  assert.ok(release, 'expected launch lock acquisition to succeed')
  onCleanup(() => release())

  assert.equal(isLocked(id, 'launch'), true)
  const dryWhileLocked = await cleanSessions({ days: 1, dryRun: true, now: CLEAN_NOW })
  assert.deepEqual(dryWhileLocked.removed, [])
  assert.equal(dryWhileLocked.skipped.find((s) => s.id === id)?.reason, 'busy')
  assert.equal(fs.existsSync(sessionDir(id)), true)

  release()
  assert.equal(isLocked(id, 'launch'), false)
  const dryAfterRelease = await cleanSessions({ days: 1, dryRun: true, now: CLEAN_NOW })
  assert.deepEqual(dryAfterRelease.removed, [id])
  assert.equal(fs.existsSync(sessionDir(id)), true)
})

test('isLocked matches claimLock for file-backed and unrecognized-entry launch locks and cleanSessions dryRun skips them as busy', async (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-lock-')
  const staleTime = new Date(Date.now() - 60_000)

  const fileId = 'codex-0000lfil'
  writeMeta(meta(fileId, { cwd: testHome, status: 'idle', updatedAt: iso(CLEAN_NOW - 10 * DAY_MS) }))
  const fileLock = join(sessions, `${fileId}.launch.lock`)
  fs.writeFileSync(fileLock, 'not a lock dir')
  fs.utimesSync(fileLock, staleTime, staleTime)

  assert.equal(isLocked(fileId, 'launch'), true)
  assert.equal(claimLock(fileId, 'launch'), null)

  const unknownId = 'codex-0000lunk'
  writeMeta(meta(unknownId, { cwd: testHome, status: 'idle', updatedAt: iso(CLEAN_NOW - 10 * DAY_MS) }))
  const dirLock = join(sessions, `${unknownId}.launch.lock`)
  fs.mkdirSync(dirLock)
  const foreignEntry = join(dirLock, 'foreign-entry')
  fs.writeFileSync(foreignEntry, 'unexpected')
  fs.utimesSync(foreignEntry, staleTime, staleTime)
  fs.utimesSync(dirLock, staleTime, staleTime)

  assert.equal(isLocked(unknownId, 'launch'), true)
  assert.equal(claimLock(unknownId, 'launch'), null)

  const dry = await cleanSessions({ days: 1, dryRun: true, now: CLEAN_NOW })
  assert.deepEqual(dry.removed, [])
  assert.equal(dry.skipped.find((s) => s.id === fileId)?.reason, 'busy')
  assert.equal(dry.skipped.find((s) => s.id === unknownId)?.reason, 'busy')
  assert.equal(fs.existsSync(sessionDir(fileId)), true)
  assert.equal(fs.existsSync(sessionDir(unknownId)), true)
})

test('readMeta returns null for structurally invalid v4 meta.json, skipped by cleanSessions and ignored by listMetas', async (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-valid-')
  const validId = 'codex-0000good'
  writeMeta(meta(validId, { cwd: testHome, status: 'idle', updatedAt: iso(CLEAN_NOW - 1_000) }))

  const writeRawMeta = (id: string, record: Record<string, unknown>) => {
    const dir = join(sessions, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'meta.json'), JSON.stringify(record))
  }

  const base = (id: string) =>
    ({
      ...meta(id, {
        cwd: testHome,
        model: null,
        effort: null,
        observed: null,
        updatedAt: iso(CLEAN_NOW - 10 * DAY_MS),
      }),
    }) as Record<string, unknown>

  const noStatus = base('codex-0000bad1')
  delete noStatus.status
  writeRawMeta('codex-0000bad1', noStatus)

  const noCleanup = base('codex-0000bad2')
  delete noCleanup.cleanup
  writeRawMeta('codex-0000bad2', noCleanup)

  writeRawMeta('codex-0000bad3', { ...base('codex-0000bad3'), port: 65536 })
  writeRawMeta('codex-0000bad4', { ...base('codex-0000bad4'), updatedAt: 123 })
  writeRawMeta('codex-0000bad5', { ...base('codex-0000bad5'), lastTurn: 'bad' })
  writeRawMeta('codex-0000bad6', { ...base('codex-0000bad6'), lastTurn: [] })
  writeRawMeta('codex-0000bad7', { ...base('codex-0000bad7'), lastTurn: { n: -1, startedAt: T0, tools: 0 } })
  writeRawMeta('codex-0000bad8', {
    ...base('codex-0000bad8'),
    lastTurn: { n: 1, startedAt: T0, tools: 0, outcome: 'unknown' },
  })
  writeRawMeta('codex-0000bad9', { ...base('codex-0000bad9'), lastTurn: { n: 1, startedAt: 123, tools: 0 } })
  writeRawMeta('codex-0000bada', { ...base('codex-0000bada'), lastTurn: { n: 1, startedAt: T0, tools: -1 } })
  writeRawMeta('codex-0000badb', { ...base('codex-0000badb'), model: 123 })
  writeRawMeta('codex-0000badc', { ...base('codex-0000badc'), effort: { level: 'high' } })
  writeRawMeta('codex-0000badd', { ...base('codex-0000badd'), createdAt: 'not-a-date' })
  writeRawMeta('codex-0000bade', {
    ...base('codex-0000bade'),
    turn: 1,
    lastTurn: { n: 2, startedAt: T0, tools: 0 },
  })
  writeRawMeta('codex-0000badf', {
    ...base('codex-0000badf'),
    turn: 2,
    lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T0, tools: 0 },
  })

  const invalidIds = [
    'codex-0000bad1',
    'codex-0000bad2',
    'codex-0000bad3',
    'codex-0000bad4',
    'codex-0000bad5',
    'codex-0000bad6',
    'codex-0000bad7',
    'codex-0000bad8',
    'codex-0000bad9',
    'codex-0000bada',
    'codex-0000badb',
    'codex-0000badc',
    'codex-0000badd',
    'codex-0000bade',
    'codex-0000badf',
  ]
  for (const id of invalidIds) {
    assert.equal(readMeta(id), null, `${id} must return null from readMeta`)
  }

  assert.deepEqual(
    listMetas().map((m) => m.id),
    [validId],
  )

  const cleaned = await cleanSessions({ days: 1, now: CLEAN_NOW })
  assert.deepEqual(cleaned.removed, [])
  for (const id of invalidIds) {
    assert.equal(cleaned.skipped.find((s) => s.id === id)?.reason, 'invalid', `${id} must be skipped as invalid`)
    assert.equal(fs.existsSync(sessionDir(id)), true, `${id} must remain on disk`)
  }
})

test('createSession exclusively creates the session directory and retries on EEXIST without overwriting an existing session', (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-create-')
  const realMkdirSync = fs.mkdirSync
  let collidingId: string | null = null

  t.mock.method(fs, 'mkdirSync', (target: fs.PathLike, options?: fs.Mode | fs.MakeDirectoryOptions | null) => {
    const dir = String(target)
    const recursive = typeof options === 'object' && options !== null && options.recursive === true
    if (!collidingId && !recursive && dirname(dir) === sessions && /^codex-[0-9a-f]{8}$/.test(basename(dir))) {
      collidingId = basename(dir)
      realMkdirSync(dir)
      fs.writeFileSync(
        join(dir, 'meta.json'),
        `${JSON.stringify(meta(collidingId, { cwd: testHome, title: 'Existing session' }), null, 2)}\n`,
      )
    }
    return realMkdirSync(target, options as fs.MakeDirectoryOptions)
  })

  const created = createSession('codex', (id: string) => meta(id, { cwd: testHome, title: 'New session' }))
  assert.ok(collidingId, 'expected createSession to attempt exclusive session directory creation')
  assert.notEqual(created.id, collidingId, 'createSession must allocate a fresh id on EEXIST')
  assert.match(created.id, /^codex-[0-9a-f]{8}$/)
  assert.deepEqual(readMeta(created.id), created)
  assert.equal(readMeta(collidingId)?.title, 'Existing session', 'existing session meta.json must not be overwritten')
  assert.equal(readMeta(created.id)?.title, 'New session')
})

test('homeDir resolves a relative SIDELIT_HOME to an absolute path', (t) => {
  const prevCwd = process.cwd()
  const prevHome = process.env.SIDELIT_HOME
  const tempCwd = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sidelit-store-rel-')))
  t.after(() => {
    process.chdir(prevCwd)
    if (prevHome === undefined) delete process.env.SIDELIT_HOME
    else process.env.SIDELIT_HOME = prevHome
    fs.rmSync(tempCwd, { recursive: true, force: true })
  })

  process.chdir(tempCwd)
  process.env.SIDELIT_HOME = 'rel-sidelit-home'
  const resolved = homeDir()
  assert.equal(isAbsolute(resolved), true, `expected absolute path, got ${resolved}`)
  assert.equal(resolved, resolve(tempCwd, 'rel-sidelit-home'))
})

test('createSession removes the newly created session directory if writing meta.json throws', (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-create-fail-')
  let attemptedId: string | null = null
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'meta.json') {
      throw Object.assign(new Error(`EIO: i/o error, rename '${String(to)}'`), { code: 'EIO' })
    }
    rename(from, to)
  })

  assert.throws(() => {
    createSession('codex', (id: string) => {
      attemptedId = id
      return meta(id, { cwd: testHome })
    })
  })

  assert.ok(attemptedId, 'expected createSession to invoke build callback')
  assert.equal(fs.existsSync(join(sessions, attemptedId)), false, 'new session directory must be removed on failure')
  assert.deepEqual(fs.readdirSync(sessions), [])
})

test('readMeta returns null for malformed observed, stallAfterSec, lastTurn.model, or lastTurn.usage fields', (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-malformed-')
  const writeRawMeta = (id: string, record: Record<string, unknown>) => {
    const dir = join(sessions, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'meta.json'), JSON.stringify(record))
  }
  // Usage as 0.5.0 wrote it, without cache writes or a cost.
  const usage = { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 300 }
  const lastTurn = {
    n: 1,
    outcome: 'done',
    startedAt: T0,
    endedAt: T0,
    model: 'obs-m',
    effort: 'high',
    tools: 0,
    usage,
  }
  const base = (id: string) => ({
    ...meta(id, { cwd: testHome, turn: 1, observed: { model: 'obs-m', effort: 'high' }, stallAfterSec: 300 }),
    lastTurn,
  })

  const validId = 'codex-0000ok01'
  writeRawMeta(validId, base(validId))
  assert.deepEqual(readMeta(validId)?.lastTurn?.usage, usage)

  const badCases: [string, Record<string, unknown>][] = [
    ['codex-0000obs1', { ...base('codex-0000obs1'), observed: 42 }],
    ['codex-0000obs2', { ...base('codex-0000obs2'), observed: [] }],
    ['codex-0000obs3', { ...base('codex-0000obs3'), observed: { model: 123 } }],
    ['codex-0000stl1', { ...base('codex-0000stl1'), stallAfterSec: 'never' }],
    ['codex-0000stl2', { ...base('codex-0000stl2'), stallAfterSec: 0 }],
    ['codex-0000stl3', { ...base('codex-0000stl3'), stallAfterSec: -5 }],
    [
      'codex-0000ltm1',
      { ...base('codex-0000ltm1'), lastTurn: { n: 1, outcome: 'done', startedAt: T0, tools: 0, model: [] } },
    ],
    ['codex-0000cost', { ...base('codex-0000cost'), lastTurn: { ...lastTurn, usage: { ...usage, costUsd: -0.01 } } }],
  ]

  for (const [id, record] of badCases) {
    writeRawMeta(id, record)
    assert.equal(readMeta(id), null, `${id} must be rejected by readMeta`)
  }
})

test('readMeta rejects turn > 0 with null lastTurn and unparseable lastTurn timestamps', (t) => {
  const { home: testHome, sessions } = isolatedHome(t, 'sidelit-store-lastturn-')
  const writeRawMeta = (id: string, record: Record<string, unknown>) => {
    const dir = join(sessions, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'meta.json'), JSON.stringify(record))
  }
  const base = (id: string, more: Partial<Meta> = {}) =>
    ({ ...meta(id, { cwd: testHome, ...more }) }) as Record<string, unknown>

  const validZero = 'codex-0000t0ok'
  writeRawMeta(validZero, base(validZero, { turn: 0, lastTurn: null }))
  assert.notEqual(readMeta(validZero), null)

  const validDone = 'codex-0000t1ok'
  writeRawMeta(
    validDone,
    base(validDone, { turn: 1, lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: T0, tools: 0 } }),
  )
  assert.notEqual(readMeta(validDone), null)

  const badCases: [string, Record<string, unknown>][] = [
    ['codex-0000t1nl', base('codex-0000t1nl', { turn: 1, lastTurn: null })],
    ['codex-0000t2nl', base('codex-0000t2nl', { turn: 2, lastTurn: null })],
    ['codex-0000bads', base('codex-0000bads', { turn: 1, lastTurn: { n: 1, startedAt: 'not-a-date', tools: 0 } })],
    [
      'codex-0000bade',
      base('codex-0000bade', {
        turn: 1,
        lastTurn: { n: 1, outcome: 'done', startedAt: T0, endedAt: 'not-a-date', tools: 0 },
      }),
    ],
  ]

  for (const [id, record] of badCases) {
    writeRawMeta(id, record)
    assert.equal(readMeta(id), null, `${id} must be rejected by readMeta`)
  }
})

test('launch lock held by a live PID stays locked regardless of mtime while dead-PID launch locks are reclaimed', async (t) => {
  const { home: testHome, sessions, onCleanup } = isolatedHome(t, 'sidelit-store-ttl-')
  const id = 'codex-0000lttl'
  writeMeta(meta(id, { cwd: testHome, status: 'idle', updatedAt: iso(CLEAN_NOW - 10 * DAY_MS) }))

  const releaseLaunch = claimLock(id, 'launch') ?? assert.fail('expected launch lock acquisition to succeed')
  onCleanup(() => releaseLaunch())
  const launchLockDir = join(sessions, `${id}.launch.lock`)
  const [launchToken] = fs.readdirSync(launchLockDir)
  assert.ok(launchToken, 'expected token file in launch lock directory')
  assert.equal(isLocked(id, 'launch'), true)
  assert.equal(claimLock(id, 'launch'), null)

  const agedAt = new Date(Date.now() - 11 * 60_000)
  fs.utimesSync(join(launchLockDir, launchToken), agedAt, agedAt)
  fs.utimesSync(launchLockDir, agedAt, agedAt)

  assert.equal(isLocked(id, 'launch'), true, 'launch lock held by a live PID must remain locked even when > 10 min old')
  assert.equal(claimLock(id, 'launch'), null, 'live-PID launch lock must not be reclaimed due to mtime')
  const dry = await cleanSessions({ days: 1, dryRun: true, now: CLEAN_NOW })
  assert.deepEqual(dry.removed, [])
  assert.equal(dry.skipped.find((s) => s.id === id)?.reason, 'busy')

  releaseLaunch()
  assert.equal(isLocked(id, 'launch'), false)

  // A launch lock held by a dead PID IS reclaimed.
  const dead = deadPid()
  fs.mkdirSync(launchLockDir)
  fs.writeFileSync(join(launchLockDir, launchToken.replace(String(process.pid), String(dead))), '')
  assert.equal(isLocked(id, 'launch'), false, 'dead-PID launch lock must not report locked')
  const reclaimedLaunch = claimLock(id, 'launch')
  assert.ok(reclaimedLaunch, 'dead-PID launch lock must be reclaimed')
  onCleanup(() => reclaimedLaunch())
  assert.equal(isLocked(id, 'launch'), true)
  assert.equal(claimLock(id, 'launch'), null)
  reclaimedLaunch()

  const releaseWorker = claimLock(id, 'worker') ?? assert.fail('expected worker lock acquisition to succeed')
  onCleanup(() => releaseWorker())
  const workerLockDir = join(sessionDir(id), 'worker.lock')
  const [workerToken] = fs.readdirSync(workerLockDir)
  assert.ok(workerToken, 'expected token file in worker lock directory')

  const veryOld = new Date(Date.now() - 11 * 60_000)
  fs.utimesSync(join(workerLockDir, workerToken), veryOld, veryOld)
  fs.utimesSync(workerLockDir, veryOld, veryOld)

  assert.equal(isLocked(id, 'worker'), true, 'worker lock with live PID must stay locked regardless of mtime')
  assert.equal(claimLock(id, 'worker'), null, 'worker lock with live PID must not be reclaimed due to mtime')
  releaseWorker()
})

test('readLive returns null for malformed live.json payloads so viewOf does not crash', (t) => {
  const { home: testHome } = isolatedHome(t, 'sidelit-store-live-')
  const id = 'codex-0000live'
  const running = meta(id, {
    cwd: testHome,
    status: 'running',
    turn: 1,
    lastTurn: { n: 1, startedAt: T0, tools: 0 },
    stallAfterSec: 300,
    workerPid: process.pid,
    port: 50123,
    token: 't'.repeat(32),
  })
  writeMeta(running)
  const liveFile = join(sessionDir(id), 'live.json')

  const valid: Live = {
    turn: 1,
    lastFrameAt: iso(NOW - 1_000),
    lastProgressAt: iso(NOW - 2_000),
    runningTools: 0,
    preview: 'Draft reply',
    thinking: 'Checking',
  }
  fs.writeFileSync(liveFile, JSON.stringify(valid))
  assert.deepEqual(readLive(id), valid)

  const malformed: [string, unknown][] = [
    ['non-string preview object', { ...valid, preview: {} }],
    ['negative runningTools', { ...valid, runningTools: -1 }],
    ['non-string thinking', { ...valid, thinking: 123 }],
    ['null payload', null],
    ['array payload', []],
  ]
  for (const [label, payload] of malformed) {
    fs.writeFileSync(liveFile, JSON.stringify(payload))
    const parsed = readLive(id)
    assert.equal(parsed, null, `${label}: readLive must return null`)
    const view = viewOf(running, parsed, true, NOW)
    assert.equal(view.status, 'running', label)
    assert.equal(view.preview, undefined, label)
    assert.equal(view.runningTools, undefined, label)
  }
})
