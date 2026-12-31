// Session persistence on disk: atomic JSON writes, event log, reply files, and exclusive session locks.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ContextFill, Permission, Usage } from '../protocol/index.ts'

export type Status = 'starting' | 'running' | 'idle'
export type Outcome = 'done' | 'stopped' | 'interrupted' | 'error'
export type EventRecord = { seq: number; ts: string; turn: number; type: string; [field: string]: unknown }
export type Live = {
  turn: number
  lastFrameAt: string
  lastProgressAt: string
  thinking?: string
  preview?: string
  runningTools: number
}

export interface LastTurn {
  n: number
  outcome?: Outcome
  kind?: string
  detail?: string
  hint?: string
  startedAt: string
  endedAt?: string
  model?: string
  effort?: string
  tools: number
  usage?: Usage
  context?: ContextFill
}

export interface Meta {
  v: 4
  id: string
  agent: string
  cwd: string
  addDirs?: string[]
  title: string | null
  owner: string | null
  coordinator?: string | null
  nativeId: string | null
  model: string | null
  effort: string | null
  observed?: { model?: string; effort?: string } | null
  permission: Permission
  status: Status
  turn: number
  lastTurn: LastTurn | null
  stallAfterSec: number | null
  cleanup: 'confirmed' | 'unconfirmed' | null
  leftoverPid: number | null
  leftoverPids?: number[]
  createdAt: string
  updatedAt: string
  workerPid: number | null
  port: number | null
  token: string | null
}

const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])
const ID = /^[a-zA-Z0-9_-]{4,64}$/
const LOCK_TOKEN = /^(\d+)-[0-9a-f]{12}$/
const PRIVATE_DIR = 0o700
const PRIVATE_FILE = 0o600
const POSIX = process.platform !== 'win32'
const fail = (code: string, message: string) => Object.assign(new Error(message), { code })
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code
const isInt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min
const isPosInt = (v: unknown): v is number => isInt(v, 1)
const optPid = (v: unknown) => v === null || isPosInt(v)
const str = (v: unknown): v is string => typeof v === 'string'
const quiet = (fn: () => void) => {
  try {
    fn()
  } catch {}
}
const lockDirFor = (id: string, name: string) =>
  name === 'launch' ? join(sessionsRoot(), `${id}.launch.lock`) : join(sessionDir(id), `${name}.lock`)
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export const homeDir = (): string => resolve(process.env.SIDELIT_HOME || join(homedir(), '.sidelit'))
export const sessionsRoot = (): string => join(homeDir(), 'sessions')
export const newSessionId = (agent: string): string => `${agent}-${randomBytes(4).toString('hex')}`

export function sliceHead(s: string, max: number): string {
  if (s.length <= max) return s
  const end = max > 0 && s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max
  return s.slice(0, end)
}
export function sessionDir(id: string): string {
  if (!ID.test(id)) throw fail('usage', `"${id}" is not a session id. Copy the id from list or start.`)
  return join(sessionsRoot(), id)
}

function ensurePrivateDir(dir: string, always: boolean): string {
  const created = fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR })
  if (POSIX && (always || created !== undefined)) fs.chmodSync(dir, PRIVATE_DIR)
  return dir
}
function ensureSessionsRoot(): string {
  if (!fs.existsSync(homeDir())) fs.mkdirSync(homeDir(), { recursive: true, mode: PRIVATE_DIR })
  return ensurePrivateDir(sessionsRoot(), false)
}
function writeAtomic(file: string, data: string, mode = PRIVATE_FILE) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temp, data, { mode })
    for (let attempt = 1; ; attempt++) {
      try {
        return fs.renameSync(temp, file)
      } catch (error) {
        if (attempt > 6 || !TRANSIENT.has(errorCode(error) ?? '')) throw error
        pause(50 * attempt)
      }
    }
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}
function readWhole<T>(file: string, parse: (text: string) => T): T | undefined {
  for (let attempt = 1; ; attempt++) {
    try {
      return parse(fs.readFileSync(file, 'utf8'))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined
      if (attempt > 5) throw fail('error', `Could not read ${file}: ${(error as Error).message}. Try again.`)
      pause(50)
    }
  }
}

export function validUsage(raw: unknown): raw is Usage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const u = raw as Record<string, unknown>
  return (
    isInt(u.inputTokens, 0) &&
    isInt(u.outputTokens, 0) &&
    [u.cachedInputTokens, u.cacheWriteInputTokens, u.cacheWrite1hInputTokens].every(
      (v) => v === undefined || isInt(v, 0),
    ) &&
    (u.costUsd === undefined || (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd >= 0))
  )
}

export function validContext(raw: unknown): raw is ContextFill {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const c = raw as Record<string, unknown>
  return isInt(c.used, 0) && isPosInt(c.size)
}

function validLastTurn(raw: unknown): boolean {
  if (raw === null) return true
  if (typeof raw !== 'object' || Array.isArray(raw)) return false
  const l = raw as Record<string, unknown>
  return (
    isInt(l.n, 0) &&
    str(l.startedAt) &&
    Number.isFinite(Date.parse(l.startedAt)) &&
    isInt(l.tools, 0) &&
    (l.outcome === undefined || ['done', 'stopped', 'interrupted', 'error'].includes(l.outcome as string)) &&
    [l.endedAt, l.kind, l.detail, l.hint, l.model, l.effort].every((v) => v === undefined || str(v)) &&
    (l.endedAt === undefined || Number.isFinite(Date.parse(l.endedAt as string))) &&
    (l.usage === undefined || validUsage(l.usage)) &&
    (l.context === undefined || validContext(l.context))
  )
}

function validMeta(raw: unknown, id: string): raw is Meta {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const m = raw as Record<string, unknown>
  if (m.v !== 4 || m.id !== id || ![m.agent, m.cwd, m.createdAt, m.updatedAt].every(str)) return false
  if (m.addDirs !== undefined && (!Array.isArray(m.addDirs) || !m.addDirs.every(str))) return false
  if (!(m.agent as string).trim() || !Number.isFinite(Date.parse(m.createdAt as string))) return false
  if (!Number.isFinite(Date.parse(m.updatedAt as string)) || !isInt(m.turn, 0)) return false
  if (!validLastTurn(m.lastTurn)) return false
  if (m.turn !== 0 && m.lastTurn === null) return false
  if (m.lastTurn !== null && (m.lastTurn as LastTurn).n !== (m.turn as number)) return false
  if (![m.model, m.effort, m.title, m.owner, m.nativeId].every((v) => v === null || str(v))) return false
  if (m.coordinator !== undefined && m.coordinator !== null && !str(m.coordinator)) return false
  if (
    m.stallAfterSec !== null &&
    !(typeof m.stallAfterSec === 'number' && Number.isFinite(m.stallAfterSec) && m.stallAfterSec > 0)
  )
    return false
  if (
    m.observed !== undefined &&
    m.observed !== null &&
    (typeof m.observed !== 'object' ||
      Array.isArray(m.observed) ||
      ![(m.observed as Record<string, unknown>).model, (m.observed as Record<string, unknown>).effort].every(
        (v) => v === undefined || str(v),
      ))
  )
    return false
  if (!['write', 'readonly'].includes(m.permission as string)) return false
  if (!['starting', 'running', 'idle'].includes(m.status as string)) return false
  if (![null, 'confirmed', 'unconfirmed'].includes(m.cleanup as null)) return false
  if (!optPid(m.leftoverPid) || !optPid(m.workerPid)) return false
  if (m.leftoverPids !== undefined && (!Array.isArray(m.leftoverPids) || !m.leftoverPids.every(isPosInt))) return false
  return (m.port === null || (isPosInt(m.port) && m.port <= 65_535)) && (m.token === null || str(m.token))
}
export function createSession(agent: string, build: (id: string) => Meta): Meta {
  ensureSessionsRoot()
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = newSessionId(agent)
    const dir = sessionDir(id)
    try {
      fs.mkdirSync(dir, { mode: PRIVATE_DIR })
    } catch (error) {
      if (errorCode(error) === 'EEXIST') continue
      throw error
    }
    try {
      if (POSIX) fs.chmodSync(dir, PRIVATE_DIR)
      const meta = build(id)
      writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
      return meta
    } catch (error) {
      quiet(() => fs.rmdirSync(dir))
      throw error
    }
  }
  throw fail('error', 'Could not allocate a unique session id. Try again.')
}
export const readMeta = (id: string): Meta | null => {
  const raw: unknown = readWhole(join(sessionDir(id), 'meta.json'), JSON.parse)
  return validMeta(raw, id) ? raw : null
}
export function writeMeta(meta: Meta): void {
  ensureSessionsRoot()
  writeAtomic(join(ensurePrivateDir(sessionDir(meta.id), true), 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
}
export const appendEvent = (id: string, record: EventRecord): void =>
  fs.appendFileSync(join(sessionDir(id), 'events.jsonl'), `${JSON.stringify(record)}\n`, { mode: PRIVATE_FILE })

function parseEventsText(text: string, since = 0): EventRecord[] {
  const records: EventRecord[] = []
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const record = JSON.parse(line) as Record<string, unknown>
      if (typeof record.seq === 'number' && record.seq > since) records.push(record as EventRecord)
    } catch {}
  }
  return records
}

export function readEvents(id: string, since = 0): EventRecord[] {
  return parseEventsText(readWhole(join(sessionDir(id), 'events.jsonl'), (body) => body) ?? '', since)
}

export function repairAndReadEvents(id: string): { seq: number; events: EventRecord[] } {
  const file = join(sessionDir(id), 'events.jsonl')
  if (!fs.existsSync(file)) return { seq: 0, events: [] }
  const bytes = fs.readFileSync(file)
  let end = bytes.length
  while (end > 0) {
    const nl = bytes.lastIndexOf(0x0a, end - 1)
    if (nl === -1) break
    if (nl + 1 < end) {
      end = nl + 1
      continue
    }
    const start = nl === 0 ? 0 : bytes.lastIndexOf(0x0a, nl - 1) + 1
    const line = bytes.subarray(start, nl).toString('utf8').trim()
    if (line) {
      try {
        const seq = (JSON.parse(line) as { seq?: unknown } | null)?.seq
        if (typeof seq === 'number') {
          if (end < bytes.length) fs.truncateSync(file, end)
          return { seq, events: parseEventsText(bytes.subarray(0, end).toString('utf8')) }
        }
      } catch {}
    }
    end = start
  }
  if (bytes.length > 0) fs.truncateSync(file, 0)
  return { seq: 0, events: [] }
}

export const repairEventLog = (id: string): number => repairAndReadEvents(id).seq

export function writeReply(id: string, n: number, text: string): void {
  writeAtomic(join(sessionDir(id), `reply-${n}.md`), text)
}
export const readReply = (id: string, file: string): string | null =>
  readWhole(join(sessionDir(id), file), String) ?? null
function validLive(raw: unknown): raw is Live {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const l = raw as Record<string, unknown>
  return (
    isInt(l.turn, 0) &&
    str(l.lastFrameAt) &&
    Number.isFinite(Date.parse(l.lastFrameAt)) &&
    str(l.lastProgressAt) &&
    Number.isFinite(Date.parse(l.lastProgressAt)) &&
    isInt(l.runningTools, 0) &&
    (l.thinking === undefined || str(l.thinking)) &&
    (l.preview === undefined || str(l.preview))
  )
}

export const writeLive = (id: string, live: Live): void =>
  writeAtomic(join(sessionDir(id), 'live.json'), JSON.stringify(live))
export const readLive = (id: string): Live | null => {
  try {
    const raw: unknown = readWhole(join(sessionDir(id), 'live.json'), JSON.parse)
    return validLive(raw) ? raw : null
  } catch {
    return null
  }
}
export function listMetas(): Meta[] {
  const root = sessionsRoot()
  if (!fs.existsSync(root)) return []
  const metas: Meta[] = []
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || !ID.test(e.name)) continue
    try {
      const m = readMeta(e.name)
      if (m) metas.push(m)
    } catch {}
  }
  return metas
}
export function isPidAlive(pid: number | null): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}
export const aliveLeftovers = (m: Meta): number[] =>
  m.cleanup !== 'unconfirmed'
    ? []
    : [...new Set([m.leftoverPid, ...(m.leftoverPids ?? [])])].filter((p): p is number => isPidAlive(p ?? null))
const fresh = (p: string) => Date.now() - (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) <= 5_000
const readLockDir = (dir: string): string[] | 'missing' | null => {
  try {
    return fs.readdirSync(dir)
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'missing' : null
  }
}
const lockBusy = (dir: string, entries: string[], deadHolder?: number) =>
  entries.some((e) => {
    const m = LOCK_TOKEN.exec(e)
    if (!m) return e !== '.stale' || fresh(join(dir, e))
    return Number(m[1]) !== deadHolder && isPidAlive(Number(m[1]))
  })
export function isLocked(id: string, name: string): boolean {
  sessionDir(id)
  const dir = lockDirFor(id, name)
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) return Boolean(stat)
  const entries = readLockDir(dir)
  if (!Array.isArray(entries)) return entries !== 'missing'
  return !entries.length ? Date.now() - stat.mtimeMs <= 5_000 : lockBusy(dir, entries)
}
function reclaimLock(lockDir: string, deadHolder?: number): boolean {
  const lstat = fs.lstatSync(lockDir, { throwIfNoEntry: false })
  if (!lstat?.isDirectory()) return !lstat
  const entries = readLockDir(lockDir)
  if (!Array.isArray(entries)) return entries === 'missing'
  if (!entries.length) {
    const stat1 = fs.statSync(lockDir, { bigint: true, throwIfNoEntry: false })
    if (!stat1 || Date.now() - Number(stat1.mtimeMs) <= 5_000) return !stat1
    const stale = join(lockDir, '.stale')
    try {
      fs.writeFileSync(stale, '', { flag: 'wx', mode: PRIVATE_FILE })
      const stat2 = fs.statSync(lockDir, { bigint: true, throwIfNoEntry: false })
      const same = Boolean(stat2 && stat2.ino === stat1.ino && stat2.birthtimeNs === stat1.birthtimeNs)
      const only = same && fs.readdirSync(lockDir).every((e) => e === '.stale')
      fs.unlinkSync(stale)
      if (only) fs.rmdirSync(lockDir)
      return only
    } catch (err) {
      return errorCode(err) === 'ENOENT'
    }
  }
  if (lockBusy(lockDir, entries, deadHolder)) return false
  let unlinked = false
  for (const e of entries) {
    try {
      fs.unlinkSync(join(lockDir, e))
      unlinked = true
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') return false
    }
  }
  if (unlinked) quiet(() => fs.rmdirSync(lockDir))
  return unlinked
}
export function claimLock(id: string, name: string, deadHolder?: number): (() => void) | null {
  const dir = sessionDir(id)
  if (name === 'launch') ensureSessionsRoot()
  else if (!fs.existsSync(dir)) return null
  const lockDir = lockDirFor(id, name)
  const tokenName = `${process.pid}-${randomBytes(6).toString('hex')}`
  const tokenFile = join(lockDir, tokenName)
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.mkdirSync(lockDir, { mode: PRIVATE_DIR })
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT') return null
      // Windows NTFS returns EPERM/EACCES while a concurrent rmdir on the same path is pending delete.
      if (!POSIX && (code === 'EPERM' || code === 'EACCES')) {
        if (fs.existsSync(lockDir)) {
          if (!reclaimLock(lockDir, deadHolder)) return null
          continue
        }
        pause(25 * (attempt + 1))
        continue
      }
      if (code !== 'EEXIST') throw error
      if (!reclaimLock(lockDir, deadHolder)) return null
      continue
    }
    try {
      fs.writeFileSync(tokenFile, '', { flag: 'wx', mode: PRIVATE_FILE })
    } catch (err) {
      quiet(() => fs.rmdirSync(lockDir))
      if (errorCode(err) === 'ENOENT') return null
      throw err
    }
    const seen = readLockDir(lockDir)
    if (!Array.isArray(seen) || !seen.includes(tokenName) || seen.some((e) => e !== tokenName && LOCK_TOKEN.test(e))) {
      quiet(() => fs.unlinkSync(tokenFile))
      continue
    }
    return () =>
      quiet(() => {
        fs.unlinkSync(tokenFile)
        fs.rmdirSync(lockDir)
      })
  }
  return null
}
