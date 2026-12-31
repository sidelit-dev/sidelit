// Background worker for one session: reconciles any dead predecessor, serves control calls, exits after 60 min idle.
import fs from 'node:fs'
import { join } from 'node:path'
import { type Agent, agents, resolveCommand } from '../protocol/index.ts'
import { type Controls, portRefused, serve, workerAlive } from './control.ts'
import { SUB_SESSION_ENV } from './coordinator.ts'
import { type SessionHandle, startSession } from './session.ts'
import * as store from './store.ts'

const IDLE_MS = 60 * 60_000
const id = process.argv[2] ?? ''
const now = () => new Date().toISOString()
const NO_WORKER = { workerPid: null, port: null, token: null } as const
let releaseLock: (() => void) | undefined
let handle: SessionHandle | undefined
let crashing = false
const unlock = () => {
  const release = releaseLock
  releaseLock = undefined
  release?.()
}

function append(meta: store.Meta, seq: number, type: string, fields: Record<string, unknown>): store.EventRecord {
  const record: store.EventRecord = { seq: seq + 1, ts: now(), turn: meta.turn, type, ...fields }
  store.appendEvent(id, record)
  return record
}

function reconcile(meta: store.Meta): store.EventRecord[] {
  if (store.aliveLeftovers(meta).length === 0) {
    const dir = store.sessionDir(id)
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('tmp-')) continue
        try {
          fs.rmSync(join(dir, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        } catch {}
      }
    } catch {}
  }
  let { seq, events } = store.repairAndReadEvents(id)
  const last = meta.lastTurn
  if (last?.outcome !== undefined) {
    const logged = events.some((e) => e.type === 'turn_end' && e.turn === last.n)
    if (!logged) {
      const { outcome, kind, detail, hint, usage, context, model } = last
      const record = append(meta, seq, 'turn_end', {
        outcome,
        kind,
        detail,
        hint,
        usage,
        ...(context && { context }),
        model,
      })
      events.push(record)
      seq = record.seq
    }
  }
  if (meta.status === 'idle' || meta.workerPid === null) return events
  if (last?.outcome === undefined) {
    const ending =
      meta.turn === 0
        ? { outcome: 'error' as const, kind: 'crashed', detail: 'The worker exited during handshake.' }
        : { outcome: 'interrupted' as const, hint: 'Check the session before continuing.' }
    meta.lastTurn = {
      n: meta.turn,
      startedAt: last?.startedAt ?? now(),
      tools: last?.tools ?? 0,
      ...last,
      ...ending,
      endedAt: now(),
    }
  }
  Object.assign(meta, { status: 'idle', updatedAt: now(), ...NO_WORKER })
  store.writeMeta(meta)
  if (last?.outcome === undefined && meta.lastTurn) {
    const { outcome, kind, detail, hint, model } = meta.lastTurn
    events.push(append(meta, seq, 'turn_end', { outcome, kind, detail, hint, model }))
  }
  return events
}

function failStart(meta: store.Meta, seq: number, error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error)
  append(meta, seq, 'handshake_failed', { kind: 'config', detail })
  if (meta.turn === 0) meta.lastTurn = { n: 0, outcome: 'error', kind: 'config', detail, startedAt: now(), tools: 0 }
  Object.assign(meta, { status: 'idle', updatedAt: now(), ...NO_WORKER })
  store.writeMeta(meta)
  unlock()
  process.exit(1)
}

async function main(): Promise<void> {
  if (!id || !fs.existsSync(join(store.sessionDir(id), 'meta.json'))) {
    console.error(`Session ${id} is missing.`)
    process.exit(1)
  }
  let claimed = store.claimLock(id, 'worker')
  if (!claimed) {
    const peek = store.readMeta(id)
    if (peek?.workerPid && peek.port !== null && (await portRefused(peek.port))) {
      claimed = store.claimLock(id, 'worker', peek.workerPid)
    }
  }
  if (!claimed) {
    console.error(`Session ${id} already has a live worker.`)
    process.exit(1)
  }
  releaseLock = claimed
  const meta = store.readMeta(id)
  if (!meta) {
    unlock()
    console.error(`Session ${id} is missing.`)
    process.exit(1)
  }
  if (meta.workerPid !== null && meta.workerPid !== process.pid && (await workerAlive(meta))) {
    unlock()
    console.error(`Session ${id} already has a live worker (${meta.workerPid}).`)
    process.exit(1)
  }
  const initialEvents = reconcile(meta)
  process.env[SUB_SESSION_ENV] = id
  let agent: Agent
  try {
    const entry = agents[meta.agent as keyof typeof agents]
    if (!entry) throw new Error(`"${meta.agent}" is not a supported agent.`)
    agent = entry.create(resolveCommand(entry.command))
  } catch (error) {
    failStart(meta, initialEvents.at(-1)?.seq ?? 0, error)
  }

  let lastActive = Date.now()
  const session = () => {
    lastActive = Date.now()
    if (!handle) throw Object.assign(new Error('The session is starting; try again in a moment.'), { code: 'busy' })
    return handle
  }
  const controls: Controls = {
    send: (body) => session().send(body),
    stop: (ifIdleTurn) => session().stop(ifIdleTurn),
  }
  const channel = await serve(controls)
  const alive = store.aliveLeftovers(meta)
  Object.assign(meta, {
    workerPid: process.pid,
    port: channel.port,
    token: channel.token,
    stallAfterSec:
      agent.stallAfterSec === undefined ? meta.stallAfterSec : Math.max(meta.stallAfterSec ?? 0, agent.stallAfterSec),
    ...(alive.length > 0
      ? { cleanup: 'unconfirmed' as const, leftoverPid: alive[0] }
      : { cleanup: null, leftoverPid: null }),
    status: 'starting',
    updatedAt: now(),
  })
  if (alive.length > 1) meta.leftoverPids = alive
  else delete meta.leftoverPids
  store.writeMeta(meta)

  handle = startSession({ agent, meta, scratchDir: store.sessionDir(id), initialEvents })
  const running = handle
  const exit = (code: number) => {
    channel.close()
    unlock()
    process.exitCode = code
    setTimeout(() => process.exit(code), 2_000).unref()
  }
  let handshakeFailed = false
  running.ready.catch(() => {
    handshakeFailed = true
  })
  void running.ended.then(() => {
    if (!crashing) exit(handshakeFailed ? 1 : 0)
  })

  const idle = setInterval(() => {
    if (meta.status !== 'idle') lastActive = Date.now()
    else if (Date.now() - lastActive > IDLE_MS) void running.close()
  }, 60_000)
  idle.unref()
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void running.close())
}

async function crashed(error: unknown): Promise<void> {
  if (crashing) return
  crashing = true
  try {
    if (!releaseLock) return
    if (handle) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        handle.close().catch(() => {}),
        new Promise((r) => {
          timer = setTimeout(r, 12_000).unref()
        }),
      ]).finally(() => clearTimeout(timer))
    }
    const meta = store.readMeta(id)
    if (meta && (handle ? meta.workerPid === process.pid : meta.workerPid === null || meta.workerPid === process.pid)) {
      const detail = `The worker failed: ${error instanceof Error ? error.message : String(error)}`
      const { lastTurn } = meta
      const open = meta.status !== 'idle' && lastTurn !== null && lastTurn.outcome === undefined
      const unstarted = meta.turn === 0 && lastTurn === null
      if (open) meta.lastTurn = { ...lastTurn, outcome: 'error', kind: 'other', detail, endedAt: now() }
      if (unstarted) meta.lastTurn = { n: 0, outcome: 'error', kind: 'crashed', detail, startedAt: now(), tools: 0 }
      Object.assign(meta, {
        status: 'idle',
        updatedAt: now(),
        ...(handle && { cleanup: 'unconfirmed' as const }),
        ...NO_WORKER,
      })
      store.writeMeta(meta)
      const seq = store.repairEventLog(id)
      if (open) append(meta, seq, 'turn_end', { outcome: 'error', kind: 'other', detail, model: lastTurn.model })
      if (unstarted) append(meta, seq, 'handshake_failed', { kind: 'crashed', detail })
    }
  } catch {
  } finally {
    unlock()
    process.exit(1)
  }
}

process.on('uncaughtException', (error) => void crashed(error))
process.on('unhandledRejection', (error) => void crashed(error))
void main().catch((error) => void crashed(error))
