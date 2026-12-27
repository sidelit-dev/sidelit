// Remove expired, inactive session directories and orphaned cleanup artifacts safely.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { workerAlive } from './control.ts'
import {
  aliveLeftovers,
  claimLock,
  isLocked,
  isPidAlive,
  type Meta,
  readMeta,
  sessionDir,
  sessionsRoot,
} from './store.ts'

export type SkipReason = 'recent' | 'active' | 'unconfirmed' | 'busy' | 'invalid'

export interface SkippedSession {
  id: string
  reason: SkipReason
  pid?: number
}

export interface CleanResult {
  days: number
  dryRun: boolean
  removed: string[]
  skipped: SkippedSession[]
}

const DAY_MS = 86_400_000
const ID = /^[a-zA-Z0-9_-]{4,64}$/
const DELETED = /^([a-zA-Z0-9_-]{4,64})\.deleted-(\d+)-[0-9a-f]{8}$/
const LAUNCH_LOCK = /^([a-zA-Z0-9_-]{4,64})\.launch\.lock$/
const isBusyErr = (err: unknown) => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

function readDeletingMarker(dir: string): string | undefined {
  try {
    return fs.readFileSync(join(dir, '.deleting'), 'utf8').trim()
  } catch {
    return undefined
  }
}

// Remove .deleting last so a partial EBUSY failure leaves the tombstone identifiable for the next clean run.
function removeTombstone(trash: string): boolean {
  for (const name of fs.readdirSync(trash)) {
    if (name === '.deleting') continue
    fs.rmSync(join(trash, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
  fs.rmSync(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  return !fs.existsSync(trash)
}

function cleanOrphanLock(root: string, entry: fs.Dirent): void {
  const lock = entry.name.match(LAUNCH_LOCK)
  if (!lock) return
  const id = lock[1] as string
  if (fs.existsSync(join(root, id)) || isLocked(id, 'launch')) return
  try {
    claimLock(id, 'launch')?.()
  } catch {}
}

async function classify(id: string, cutoff: number): Promise<SkippedSession | null> {
  let meta: Meta | null
  try {
    meta = readMeta(id)
  } catch {
    return { id, reason: 'invalid' }
  }
  if (!meta) return { id, reason: 'invalid' }
  if (Date.parse(meta.updatedAt) >= cutoff) return { id, reason: 'recent' }
  const alive = aliveLeftovers(meta)
  if (alive.length > 0) return { id, reason: 'unconfirmed', pid: alive[0] }
  if ((await workerAlive(meta)) || isPidAlive(meta.workerPid)) {
    return { id, reason: 'active', ...(typeof meta.workerPid === 'number' && { pid: meta.workerPid }) }
  }
  return null
}

export async function cleanSessions(options?: { days?: number; dryRun?: boolean; now?: number }): Promise<CleanResult> {
  const days = options?.days ?? 30
  const dryRun = options?.dryRun === true
  const now = options?.now ?? Date.now()
  const cutoff = now - days * DAY_MS
  const root = sessionsRoot()
  if (!fs.existsSync(root)) return { days, dryRun, removed: [], skipped: [] }

  const entries = fs
    .readdirSync(root, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const removed: string[] = []
  const skipped: SkippedSession[] = []

  for (const entry of entries) {
    if (!entry.isSymbolicLink() && entry.isDirectory() && LAUNCH_LOCK.test(entry.name)) {
      if (!dryRun) cleanOrphanLock(root, entry)
      continue
    }
    const del = !entry.isSymbolicLink() && entry.isDirectory() ? entry.name.match(DELETED) : null
    if (del && readDeletingMarker(join(root, entry.name)) === del[1]) {
      const id = del[1] as string
      if (dryRun) {
        if (isLocked(id, 'launch')) skipped.push({ id: entry.name, reason: 'busy' })
        else removed.push(entry.name)
        continue
      }
      let release: (() => void) | null
      try {
        release = claimLock(id, 'launch')
      } catch (err) {
        if (isBusyErr(err)) {
          skipped.push({ id: entry.name, reason: 'busy' })
          continue
        }
        throw err
      }
      if (!release) {
        skipped.push({ id: entry.name, reason: 'busy' })
        continue
      }
      const full = join(root, entry.name)
      try {
        let gone = false
        try {
          gone = removeTombstone(full)
        } catch {}
        if (gone || !fs.existsSync(full)) removed.push(entry.name)
        else skipped.push({ id: entry.name, reason: 'busy' })
      } finally {
        release()
      }
      continue
    }
    if (entry.isSymbolicLink() || !entry.isDirectory() || !ID.test(entry.name)) {
      skipped.push({ id: entry.name, reason: 'invalid' })
      continue
    }
    const skip = await classify(entry.name, cutoff)
    if (skip) {
      skipped.push(skip)
      continue
    }
    if (dryRun) {
      if (isLocked(entry.name, 'launch')) {
        skipped.push({ id: entry.name, reason: 'busy' })
        continue
      }
      if (isLocked(entry.name, 'worker')) {
        skipped.push({ id: entry.name, reason: 'active' })
        continue
      }
      removed.push(entry.name)
      continue
    }
    let release: (() => void) | null
    try {
      release = claimLock(entry.name, 'launch')
    } catch (err) {
      if (isBusyErr(err)) {
        skipped.push({ id: entry.name, reason: 'busy' })
        continue
      }
      throw err
    }
    if (!release) {
      skipped.push({ id: entry.name, reason: 'busy' })
      continue
    }
    try {
      const dir = sessionDir(entry.name)
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        skipped.push({ id: entry.name, reason: 'invalid' })
        continue
      }
      const freshSkip = await classify(entry.name, cutoff)
      if (freshSkip) {
        skipped.push(freshSkip)
        continue
      }
      let wLock: (() => void) | null
      try {
        wLock = claimLock(entry.name, 'worker')
      } catch (err) {
        if (isBusyErr(err)) {
          skipped.push({ id: entry.name, reason: 'busy' })
          continue
        }
        throw err
      }
      if (!wLock) {
        skipped.push({ id: entry.name, reason: 'active' })
        continue
      }
      const marker = join(dir, '.deleting')
      try {
        fs.writeFileSync(marker, entry.name, { mode: 0o600 })
      } catch (err) {
        wLock()
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') continue
        if (isBusyErr(err)) {
          skipped.push({ id: entry.name, reason: 'busy' })
          continue
        }
        throw err
      }
      const trash = join(root, `${entry.name}.deleted-${process.pid}-${randomBytes(4).toString('hex')}`)
      try {
        fs.renameSync(dir, trash)
      } catch (err) {
        try {
          fs.rmSync(marker, { force: true })
        } catch {}
        wLock()
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') continue
        if (isBusyErr(err)) {
          skipped.push({ id: entry.name, reason: 'busy' })
          continue
        }
        throw err
      }
      let rmErr: unknown
      let gone = false
      try {
        gone = removeTombstone(trash)
      } catch (err) {
        rmErr = err
      }
      if (!gone) {
        if (rmErr && !isBusyErr(rmErr)) throw rmErr
        skipped.push({ id: entry.name, reason: 'busy' })
        continue
      }
      removed.push(entry.name)
    } finally {
      release()
    }
  }

  return { days, dryRun, removed, skipped }
}
