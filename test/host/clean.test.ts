// Contract tests for POSIX 0o700/0o600 privacy, external launch locks, and cleanSessions safety rules.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { cleanSessions } from '../../sidelit/scripts/host/clean.ts'
import {
  appendEvent,
  claimLock,
  listMetas,
  type Meta,
  sessionDir,
  writeLive,
  writeMeta,
  writeReply,
} from '../../sidelit/scripts/host/store.ts'
import { deadPid, isolatedHome } from '../helpers/cli.ts'

const DAY_MS = 86_400_000
const NOW = Date.parse('2026-12-25T12:00:00.000Z')
const T0 = '2026-12-10T09:00:00.000Z'
const iso = (ms: number) => new Date(ms).toISOString()

function buildMeta(id: string, cwd: string, more: Partial<Meta> = {}): Meta {
  return {
    v: 4,
    id,
    agent: 'codex',
    cwd,
    title: null,
    owner: null,
    nativeId: 'thread-9',
    model: null,
    effort: null,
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

function cleanHome(t: TestContext) {
  const { home, sessions, onCleanup } = isolatedHome(t, 'sidelit-clean-host-')
  const stage = (id: string, more: Partial<Meta> = {}): Meta => {
    const record = buildMeta(id, home, more)
    writeMeta(record)
    return record
  }
  return { home, sessions, onCleanup, stage }
}

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return []
  const found: string[] = []
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const key = rel ? `${rel}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, key)
      else found.push(key)
    }
  }
  walk(root, '')
  return found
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

test('sessions root and session dir are 0o700, session files are 0o600, and pre-existing custom SIDELIT_HOME keeps 0o755', {
  skip: process.platform === 'win32',
}, (t) => {
  const { home, sessions, stage } = cleanHome(t)
  fs.chmodSync(home, 0o755)
  assert.equal(fs.statSync(home).mode & 0o777, 0o755)

  const id = 'codex-0000perm'
  stage(id)
  writeReply(id, 1, 'First reply.')
  writeLive(id, { turn: 1, lastFrameAt: T0, lastProgressAt: T0, runningTools: 0 })
  appendEvent(id, { seq: 1, ts: T0, turn: 1, type: 'text', text: 'First reply.' })

  const dir = sessionDir(id)
  assert.equal(fs.statSync(home).mode & 0o777, 0o755, 'pre-existing SIDELIT_HOME mode must not be altered')
  assert.equal(fs.statSync(sessions).mode & 0o777, 0o700, 'sessions root must be 0o700')
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'session dir must be 0o700')
  assert.equal(fs.statSync(join(dir, 'meta.json')).mode & 0o777, 0o600, 'meta.json must be 0o600')
  assert.equal(fs.statSync(join(dir, 'reply-1.md')).mode & 0o777, 0o600, 'reply-1.md must be 0o600')
  assert.equal(fs.statSync(join(dir, 'live.json')).mode & 0o777, 0o600, 'live.json must be 0o600')
  assert.equal(fs.statSync(join(dir, 'events.jsonl')).mode & 0o777, 0o600, 'events.jsonl must be 0o600')

  // Subsequent writes/appends preserve private permissions without altering custom SIDELIT_HOME.
  stage(id, { turn: 2 })
  writeReply(id, 1, 'Updated reply.')
  writeLive(id, { turn: 2, lastFrameAt: T0, lastProgressAt: T0, runningTools: 1 })
  appendEvent(id, { seq: 2, ts: T0, turn: 2, type: 'text', text: 'Second event.' })

  assert.equal(fs.statSync(home).mode & 0o777, 0o755)
  for (const file of ['meta.json', 'reply-1.md', 'live.json', 'events.jsonl']) {
    assert.equal(fs.statSync(join(dir, file)).mode & 0o777, 0o600, `${file} must remain 0o600`)
  }
})

test('claimLock(id, "launch") creates sessions root with 0o700 without modifying custom SIDELIT_HOME or creating sessionDir', {
  skip: process.platform === 'win32',
}, (t) => {
  const { home, sessions, onCleanup } = cleanHome(t)
  fs.chmodSync(home, 0o755)
  const id = 'codex-0000lckp'

  const release = claimLock(id, 'launch')
  assert.ok(release, 'launch lock claim should succeed')
  onCleanup(() => release())

  assert.equal(fs.statSync(home).mode & 0o777, 0o755, 'pre-existing SIDELIT_HOME mode must not be altered')
  assert.equal(fs.statSync(sessions).mode & 0o777, 0o700, 'sessions root must be 0o700')
  assert.equal(fs.existsSync(sessionDir(id)), false, 'launch lock must not create sessionDir(id)')
})

test('claimLock(id, "launch") stores lock outside sessionDir(id) under sessionsRoot and never creates sessionDir(id)', (t) => {
  const { sessions } = cleanHome(t)
  const id = 'codex-0000extl'
  const dir = sessionDir(id)
  assert.equal(fs.existsSync(dir), false)

  const release = claimLock(id, 'launch')
  assert.ok(release, 'initial launch lock should succeed')
  try {
    assert.equal(fs.existsSync(dir), false, 'claimLock(launch) must not create sessionDir(id)')
    const filesUnderSessions = listFiles(sessions)
    assert.ok(filesUnderSessions.length > 0, 'launch lock file should exist under sessionsRoot')
    assert.equal(
      filesUnderSessions.some((file) => file.startsWith(`${id}/`)),
      false,
      `launch lock must live outside sessionDir(id): ${filesUnderSessions.join(', ')}`,
    )
    assert.equal(claimLock(id, 'launch'), null, 'held launch lock must reject concurrent claim')
    assert.deepEqual(listMetas(), [], 'external launch lock must not appear as a session in listMetas')
  } finally {
    release()
  }

  assert.equal(fs.existsSync(dir), false, 'releasing launch lock must not create sessionDir(id)')
  const reacquired = claimLock(id, 'launch')
  assert.ok(reacquired, 'launch lock should be re-acquirable after release')
  reacquired()
  assert.equal(fs.existsSync(dir), false)
})

test('cleanSessions removes expired inactive and crashed dead-worker sessions while keeping exact boundary and recent sessions', async (t) => {
  const { stage } = cleanHome(t)
  const gonePid = deadPid()

  const oldIdle = stage('codex-0000old1', { status: 'idle', updatedAt: iso(NOW - 30 * DAY_MS - 1_000) })
  const oldCrashed = stage('codex-0000old2', {
    status: 'running',
    workerPid: gonePid,
    port: 1,
    token: 'd'.repeat(32),
    cleanup: null,
    updatedAt: iso(NOW - 45 * DAY_MS),
  })
  const oldConfirmed = stage('codex-0000old3', {
    status: 'idle',
    cleanup: 'confirmed',
    leftoverPid: null,
    updatedAt: iso(NOW - 31 * DAY_MS),
  })
  const exactBoundary = stage('codex-0000bnd1', { status: 'idle', updatedAt: iso(NOW - 30 * DAY_MS) })
  const freshRecent = stage('codex-0000rec1', { status: 'idle', updatedAt: iso(NOW - 5 * DAY_MS) })

  const res = await cleanSessions({ now: NOW })
  assert.equal(res.days, 30)
  assert.equal(res.dryRun, false)
  assert.deepEqual([...res.removed].sort(), [oldIdle.id, oldCrashed.id, oldConfirmed.id].sort())

  for (const id of [oldIdle.id, oldCrashed.id, oldConfirmed.id]) {
    assert.equal(fs.existsSync(sessionDir(id)), false, `${id} should be removed from disk`)
  }
  for (const id of [exactBoundary.id, freshRecent.id]) {
    assert.equal(res.skipped.find((s) => s.id === id)?.reason, 'recent', `${id} should be skipped as recent`)
    assert.equal(fs.existsSync(sessionDir(id)), true, `${id} should remain on disk`)
  }

  // Custom retention window removes sessions older than --days while keeping newer ones.
  const veryFresh = stage('codex-0000rec2', { status: 'idle', updatedAt: iso(NOW - 2 * DAY_MS) })
  const custom = await cleanSessions({ days: 3, now: NOW })
  assert.equal(custom.days, 3)
  assert.deepEqual([...custom.removed].sort(), [exactBoundary.id, freshRecent.id].sort())
  assert.equal(custom.skipped.find((s) => s.id === veryFresh.id)?.reason, 'recent')
  assert.equal(fs.existsSync(sessionDir(freshRecent.id)), false)
  assert.equal(fs.existsSync(sessionDir(veryFresh.id)), true)
})

test('cleanSessions skips active (live workerPid or worker lock) and busy (launch lock) sessions', async (t) => {
  const { stage, onCleanup } = cleanHome(t)
  const oldAt = iso(NOW - 60 * DAY_MS)

  const liveWorker = stage('codex-0000act1', { status: 'running', workerPid: process.pid, updatedAt: oldAt })
  const workerLocked = stage('codex-0000act2', { status: 'idle', workerPid: null, updatedAt: oldAt })
  const launchBusy = stage('codex-0000bsy1', { status: 'idle', workerPid: null, updatedAt: oldAt })
  const removable = stage('codex-0000rem1', { status: 'idle', workerPid: null, updatedAt: oldAt })

  const releaseWorker = claimLock(workerLocked.id, 'worker')
  assert.ok(releaseWorker, 'worker lock should be acquired')
  onCleanup(() => releaseWorker())

  let releaseLaunch = claimLock(launchBusy.id, 'launch')
  assert.ok(releaseLaunch, 'launch lock should be acquired')
  onCleanup(() => releaseLaunch?.())

  const res = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual(res.removed, [removable.id])
  assert.equal(fs.existsSync(sessionDir(removable.id)), false)

  assert.equal(res.skipped.find((s) => s.id === liveWorker.id)?.reason, 'active')
  assert.equal(res.skipped.find((s) => s.id === workerLocked.id)?.reason, 'active')
  assert.equal(res.skipped.find((s) => s.id === launchBusy.id)?.reason, 'busy')
  for (const id of [liveWorker.id, workerLocked.id, launchBusy.id]) {
    assert.equal(fs.existsSync(sessionDir(id)), true, `${id} must be preserved`)
  }

  // Once the launch lock is released, the formerly busy session becomes removable.
  releaseLaunch()
  releaseLaunch = null
  const afterRelease = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual(afterRelease.removed, [launchBusy.id])
  assert.equal(fs.existsSync(sessionDir(launchBusy.id)), false)
})

test('cleanSessions skips unconfirmed cleanup only while leftoverPid is alive and removes dead or null leftoverPid', async (t) => {
  const { stage } = cleanHome(t)
  const oldAt = iso(NOW - 90 * DAY_MS)
  const gonePid = deadPid()

  const withLiveLeftover = stage('codex-0000unc1', {
    status: 'idle',
    workerPid: null,
    cleanup: 'unconfirmed',
    leftoverPid: process.pid,
    updatedAt: oldAt,
  })
  const withDeadLeftover = stage('codex-0000unc2', {
    status: 'idle',
    workerPid: null,
    cleanup: 'unconfirmed',
    leftoverPid: gonePid,
    updatedAt: oldAt,
  })
  const withNullLeftover = stage('codex-0000unc3', {
    status: 'idle',
    workerPid: null,
    cleanup: 'unconfirmed',
    leftoverPid: null,
    updatedAt: oldAt,
  })

  const res = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual([...res.removed].sort(), [withDeadLeftover.id, withNullLeftover.id].sort())

  const liveSkip = res.skipped.find((s) => s.id === withLiveLeftover.id)
  assert.ok(liveSkip, 'unconfirmed session with live leftoverPid must be skipped')
  assert.equal(liveSkip.reason, 'unconfirmed')
  assert.equal(liveSkip.pid, process.pid)

  assert.equal(fs.existsSync(sessionDir(withLiveLeftover.id)), true)
  assert.equal(fs.existsSync(sessionDir(withDeadLeftover.id)), false)
  assert.equal(fs.existsSync(sessionDir(withNullLeftover.id)), false)
})

test('cleanSessions skips corrupt meta, mismatched meta.id, missing meta, stray files, and symlinks without deleting symlink or target', async (t) => {
  const { home, sessions, onCleanup } = cleanHome(t)
  fs.mkdirSync(sessions, { recursive: true })
  const oldAt = iso(NOW - 90 * DAY_MS)

  const corruptId = 'codex-corrupt1'
  fs.mkdirSync(join(sessions, corruptId))
  fs.writeFileSync(join(sessions, corruptId, 'meta.json'), '{"v":3,"id":"codex-corrupt1","agent":')

  const mismatchId = 'codex-mismatc1'
  fs.mkdirSync(join(sessions, mismatchId))
  fs.writeFileSync(
    join(sessions, mismatchId, 'meta.json'),
    JSON.stringify(buildMeta('codex-other999', home, { updatedAt: oldAt })),
  )

  const missingMetaId = 'codex-missing1'
  fs.mkdirSync(join(sessions, missingMetaId))

  const strayFile = 'stray-notes.txt'
  fs.writeFileSync(join(sessions, strayFile), 'do not delete')

  // Point a symlink inside sessions/ to an external directory that looks like an expired session.
  const outsideTarget = fs.mkdtempSync(join(tmpdir(), 'sidelit-symlink-target-'))
  onCleanup(() => fs.rmSync(outsideTarget, { recursive: true, force: true }))
  const symlinkId = 'codex-symlink1'
  fs.writeFileSync(join(outsideTarget, 'meta.json'), JSON.stringify(buildMeta(symlinkId, home, { updatedAt: oldAt })))
  fs.writeFileSync(join(outsideTarget, 'sentinel.txt'), 'precious external data')
  const symlinkPath = join(sessions, symlinkId)
  fs.symlinkSync(outsideTarget, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir')

  const res = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual(res.removed, [])

  for (const name of [corruptId, mismatchId, missingMetaId, strayFile, symlinkId]) {
    assert.equal(res.skipped.find((s) => s.id === name)?.reason, 'invalid', `${name} must be skipped as invalid`)
  }
  assert.equal(fs.existsSync(join(sessions, corruptId, 'meta.json')), true)
  assert.equal(fs.existsSync(join(sessions, mismatchId, 'meta.json')), true)
  assert.equal(fs.existsSync(join(sessions, missingMetaId)), true)
  assert.equal(fs.readFileSync(join(sessions, strayFile), 'utf8'), 'do not delete')
  assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true, 'symlink itself must remain untouched')
  assert.equal(
    fs.readFileSync(join(outsideTarget, 'sentinel.txt'), 'utf8'),
    'precious external data',
    'symlink target contents must remain untouched',
  )
})

test('cleanSessions never deletes unknown backup files, directories, or non-session lock files under sessions/', async (t) => {
  const { sessions } = cleanHome(t)
  fs.mkdirSync(sessions, { recursive: true })

  const backupFile = join(sessions, 'notes.deleted-backup')
  fs.writeFileSync(backupFile, 'user notes')

  const archiveDir = join(sessions, 'archive.deleted-manual')
  fs.mkdirSync(archiveDir)
  fs.writeFileSync(join(archiveDir, 'keep.txt'), 'manual archive')

  const bogusLock = join(sessions, 'foo.launch.lock')
  fs.writeFileSync(bogusLock, 'not a sidelit lock')
  const staleTime = new Date(Date.now() - 60_000)
  fs.utimesSync(bogusLock, staleTime, staleTime)

  const res = await cleanSessions({ days: 1, now: NOW })
  assert.deepEqual(res.removed, [])
  for (const name of ['notes.deleted-backup', 'archive.deleted-manual', 'foo.launch.lock']) {
    assert.equal(res.skipped.find((s) => s.id === name)?.reason, 'invalid', `${name} must be skipped as invalid`)
  }
  assert.equal(fs.readFileSync(backupFile, 'utf8'), 'user notes')
  assert.equal(fs.readFileSync(join(archiveDir, 'keep.txt'), 'utf8'), 'manual archive')
  assert.equal(fs.readFileSync(bogusLock, 'utf8'), 'not a sidelit lock')
})

test('cleanSessions with dryRun reports removable sessions without deleting files or creating lock directories', async (t) => {
  const { home, sessions, stage } = cleanHome(t)

  // On an untouched home, dryRun must not create sessions/ or lock directories.
  const empty = await cleanSessions({ days: 30, dryRun: true, now: NOW })
  assert.equal(empty.days, 30)
  assert.equal(empty.dryRun, true)
  assert.deepEqual(empty.removed, [])
  assert.deepEqual(empty.skipped, [])
  assert.equal(fs.existsSync(sessions), false, 'dryRun must not create sessions root')

  const oldId = 'codex-0000dry1'
  const recentId = 'codex-0000dry2'
  stage(oldId, { updatedAt: iso(NOW - 45 * DAY_MS) })
  stage(recentId, { updatedAt: iso(NOW - 2 * DAY_MS) })
  const before = treeSnapshot(home)

  const preview = await cleanSessions({ days: 30, dryRun: true, now: NOW })
  assert.equal(preview.days, 30)
  assert.equal(preview.dryRun, true)
  assert.deepEqual(preview.removed, [oldId])
  assert.equal(preview.skipped.find((s) => s.id === recentId)?.reason, 'recent')
  assert.deepEqual(treeSnapshot(home), before, 'dryRun must not delete files or create locks')
})

test('cleanSessions skips user-created .deleted-<pid>-<hex> directories without a .deleting marker on dryRun and live', async (t) => {
  const { sessions } = cleanHome(t)
  fs.mkdirSync(sessions, { recursive: true })
  const userDirName = 'archive.deleted-999999901-deadbeef'
  const userDir = join(sessions, userDirName)
  fs.mkdirSync(userDir)
  fs.writeFileSync(join(userDir, 'notes.txt'), 'user notes')

  const dry = await cleanSessions({ days: 1, dryRun: true, now: NOW })
  assert.deepEqual(dry.removed, [])
  assert.equal(dry.skipped.find((s) => s.id === userDirName)?.reason, 'invalid')
  assert.equal(fs.readFileSync(join(userDir, 'notes.txt'), 'utf8'), 'user notes')

  const live = await cleanSessions({ days: 1, now: NOW })
  assert.deepEqual(live.removed, [])
  assert.equal(live.skipped.find((s) => s.id === userDirName)?.reason, 'invalid')
  assert.equal(fs.readFileSync(join(userDir, 'notes.txt'), 'utf8'), 'user notes')
})

test('cleanSessions reports genuine .deleted-<deadPid>-<hex> tombstones with matching .deleting marker on dryRun and removes them on live', async (t) => {
  const { home, sessions } = cleanHome(t)
  fs.mkdirSync(sessions, { recursive: true })
  const gonePid = deadPid()
  const tombstoneId = 'codex-0000tomb'
  const tombstoneName = `${tombstoneId}.deleted-${gonePid}-deadbeef`
  const tombstoneDir = join(sessions, tombstoneName)
  fs.mkdirSync(tombstoneDir)
  fs.writeFileSync(join(tombstoneDir, '.deleting'), tombstoneId)
  fs.writeFileSync(
    join(tombstoneDir, 'meta.json'),
    JSON.stringify(buildMeta(tombstoneId, home, { updatedAt: iso(NOW - 60 * DAY_MS) })),
  )

  const dry = await cleanSessions({ days: 30, dryRun: true, now: NOW })
  assert.equal(dry.removed.length, 1)
  assert.ok(
    dry.removed[0] === tombstoneName || dry.removed[0] === tombstoneId,
    `unexpected dryRun removed entry: ${JSON.stringify(dry.removed)}`,
  )
  assert.equal(fs.existsSync(tombstoneDir), true, 'dryRun must not delete tombstone directory')

  const live = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual(live.removed, dry.removed)
  assert.equal(fs.existsSync(tombstoneDir), false, 'live cleanSessions must delete genuine tombstone')
})

test('cleanSessions keeps .deleting tombstone without rolling back on partial EBUSY and reaps it once unlocked', async (t) => {
  const { sessions, stage } = cleanHome(t)
  const id = 'codex-0000ebsy'
  stage(id, { updatedAt: iso(NOW - 60 * DAY_MS) })
  writeReply(id, 1, 'First reply.')
  writeReply(id, 2, 'Locked reply.')

  const realRmSync = fs.rmSync
  const realUnlinkSync = fs.unlinkSync
  let blockBusy = true
  let rmBlocked = false
  const ebusy = (target: string) =>
    Object.assign(new Error(`EBUSY: resource busy or locked, rm '${target}'`), { code: 'EBUSY' })

  t.mock.method(fs, 'rmSync', (target: fs.PathLike, opts?: fs.RmOptions) => {
    const str = String(target)
    if (blockBusy) {
      if (basename(str).startsWith(`${id}.deleted-`)) {
        // Simulate a partial recursive delete where meta.json is gone before reply-2.md hits EBUSY.
        realRmSync(join(str, 'meta.json'), { force: true })
        rmBlocked = true
        throw ebusy(join(str, 'reply-2.md'))
      }
      if (basename(dirname(str)).startsWith(`${id}.deleted-`) && basename(str) === 'reply-2.md') {
        realRmSync(join(dirname(str), 'meta.json'), { force: true })
        rmBlocked = true
        throw ebusy(str)
      }
    }
    realRmSync(target, opts)
  })
  t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    const str = String(target)
    if (blockBusy && basename(dirname(str)).startsWith(`${id}.deleted-`) && basename(str) === 'reply-2.md') {
      realRmSync(join(dirname(str), 'meta.json'), { force: true })
      rmBlocked = true
      throw ebusy(str)
    }
    realUnlinkSync(target)
  })

  const res = await cleanSessions({ days: 30, now: NOW })
  assert.equal(rmBlocked, true, 'expected deleting reply-2.md inside trash to fail with EBUSY')
  assert.deepEqual(res.removed, [])
  assert.deepEqual(res.skipped, [{ id, reason: 'busy' }])
  assert.equal(fs.existsSync(sessionDir(id)), false, 'half-deleted directory must not be rolled back to sessions/<id>')

  const tombstones = fs.readdirSync(sessions).filter((name) => name.startsWith(`${id}.deleted-`))
  assert.equal(tombstones.length, 1, `expected one tombstone, found: ${JSON.stringify(tombstones)}`)
  const tombstone = tombstones[0] as string
  const tombstoneDir = join(sessions, tombstone)
  assert.equal(fs.readFileSync(join(tombstoneDir, '.deleting'), 'utf8').trim(), id)
  assert.equal(fs.existsSync(join(tombstoneDir, 'meta.json')), false)
  assert.equal(fs.existsSync(join(tombstoneDir, 'reply-2.md')), true)

  blockBusy = false
  const dry = await cleanSessions({ days: 30, dryRun: true, now: NOW })
  assert.deepEqual(dry.removed, [tombstone])
  assert.equal(fs.existsSync(tombstoneDir), true, 'dryRun must not delete the tombstone')

  const live = await cleanSessions({ days: 30, now: NOW })
  assert.deepEqual(live.removed, [tombstone])
  assert.equal(fs.existsSync(tombstoneDir), false, 'live cleanSessions must delete the unlocked tombstone')
  assert.equal(fs.existsSync(sessionDir(id)), false)
})
