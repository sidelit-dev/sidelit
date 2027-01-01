// Read-only session queries: wait, read (reply, paginated events, or turn summaries), and session filtering.
import crypto from 'node:crypto'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { workerAlive } from '../host/control.ts'
import * as store from '../host/store.ts'
import { type SessionView, viewOf } from '../host/view.ts'
import {
  type Block,
  cmd,
  fail,
  nest,
  nextFor,
  nextWait,
  type Output,
  pick,
  READ,
  READ_JSON,
  SESSION,
  sessionLines,
  single,
} from './output.ts'

type View = SessionView
type Meta = store.Meta

export const POLL_MS = Number(process.env.SIDELIT_POLL_MS) || 500
const KEEPALIVE_MS = Number(process.env.SIDELIT_KEEPALIVE_MS) || 15_000
// Large enough that almost every code review comes back in one read call without needing --full.
const DEFAULT_REPLY_CHARS = 32_000
const MAX_TURN_EVENTS = 20_000
const BRIEF_CHARS = 240
const CONVERSATION_UUID_LINK = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi

export interface TurnSummary {
  n: number
  startedAt: string
  endedAt?: string
  outcome?: string
  kind?: string
  tools: number
  failedTools?: number
  usage?: Record<string, unknown>
  context?: Record<string, unknown>
  model?: string
  brief?: string
  briefId?: string
}

interface TurnDraft {
  n: number
  startedAt: string
  endedAt?: string
  outcome?: string
  kind?: string
  tools: number
  failedTools: number
  usage?: Record<string, unknown>
  context?: Record<string, unknown>
  model?: string
  rawBrief: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const ownerKey = (raw: string) => crypto.hash('sha256', `sidelit-owner-v1:${raw}`).slice(0, 16)
const redactConversationLinks = (text: string) =>
  text.replace(CONVERSATION_UUID_LINK, (_, uuid: string) => `conversation://${ownerKey(uuid.toLowerCase())}`)

function truncateBrief(brief: string): string {
  if (brief.length <= BRIEF_CHARS) return brief
  let cut = store.sliceHead(brief, BRIEF_CHARS).trimEnd()
  const backtickCount = (cut.match(/`/g) ?? []).length
  if (backtickCount % 2 === 1) {
    const lastTick = cut.lastIndexOf('`')
    // Trim a sliced trailing inline code span before its opening backtick, or close longer spans cleanly.
    if (lastTick > 0 && cut.length - lastTick <= 32) {
      cut = cut.slice(0, lastTick).trimEnd()
    } else {
      cut = `${cut}\``
    }
  }
  return `${cut}…`
}

function summarizeTurns(events: store.EventRecord[]): TurnSummary[] {
  const drafts: TurnDraft[] = []
  let calls = new Map<string, string>()

  for (const ev of events) {
    if (ev.type === 'input') {
      drafts.push({
        n: Number(ev.turn),
        startedAt: String(ev.ts),
        tools: 0,
        failedTools: 0,
        rawBrief: String(ev.text ?? ''),
      })
      calls = new Map()
      continue
    }
    const turn = drafts.at(-1)
    if (!turn) continue

    if (ev.type === 'tool') {
      const key = String(ev.key)
      const status = String(ev.status)
      const prev = calls.get(key)
      if (prev !== undefined) {
        const wasFailed = prev === 'failed'
        calls.set(key, status)
        if (!wasFailed && status === 'failed') turn.failedTools += 1
      } else {
        calls.set(key, status === 'started' ? 'running' : status)
        turn.tools += 1
        if (status === 'failed') turn.failedTools += 1
      }
    } else if (ev.type === 'turn_end') {
      turn.endedAt = String(ev.ts)
      turn.outcome = typeof ev.outcome === 'string' ? ev.outcome : String(ev.outcome ?? '')
      turn.kind = typeof ev.kind === 'string' && ev.kind ? ev.kind : undefined
      turn.model = typeof ev.model === 'string' && ev.model ? ev.model : undefined
      turn.usage = isRecord(ev.usage) ? ev.usage : undefined
      turn.context = isRecord(ev.context) ? ev.context : undefined
    }
  }

  return drafts.map((turn): TurnSummary => {
    const redacted = redactConversationLinks(turn.rawBrief.trim())
    return {
      n: turn.n,
      startedAt: turn.startedAt,
      ...(turn.endedAt && { endedAt: turn.endedAt }),
      ...(turn.outcome && { outcome: turn.outcome }),
      ...(turn.kind && { kind: turn.kind }),
      tools: turn.tools,
      ...(turn.failedTools > 0 && { failedTools: turn.failedTools }),
      ...(turn.usage && { usage: turn.usage }),
      ...(turn.context && { context: turn.context }),
      ...(turn.model && { model: turn.model }),
      ...(redacted && {
        brief: truncateBrief(redacted),
        briefId: crypto.hash('sha256', redacted).slice(0, 16),
      }),
    }
  })
}

export function load(id: string): Meta {
  return store.readMeta(id) ?? fail('not_found', `There is no session "${id}". Check the id against list.`)
}

export async function look(meta: Meta): Promise<View> {
  const shouldProbe = (m: Meta) => m.status !== 'idle' || (m.turn > 0 && m.nativeId === null && m.port !== null)
  let alive = shouldProbe(meta) && (await workerAlive(meta))
  if (!alive && meta.status !== 'idle') {
    const after = store.readMeta(meta.id)
    if (after && (after.status === 'idle' || after.turn !== meta.turn || after.port !== meta.port)) {
      meta = after
      alive = shouldProbe(meta) && (await workerAlive(meta))
    }
  }
  const launching = !alive && store.isLocked(meta.id, 'launch')
  const view = viewOf(
    meta,
    meta.status === 'running' && alive ? store.readLive(meta.id) : null,
    alive || launching,
    Date.now(),
  )
  return launching ? { ...view, status: 'starting' } : view
}

const dirKey = (dir: string) => (process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir))

export function mine(owner: string | null): Meta[] {
  const here = dirKey(process.cwd())
  return store.listMetas().filter((m) => (owner ? m.owner === owner : m.cwd !== '' && dirKey(m.cwd) === here))
}

export async function wait(
  given: string[],
  any: boolean,
  timeout: number | undefined,
  owner: string | null,
): Promise<Output> {
  const active = async () => (await Promise.all(mine(owner).map(look))).filter((v) => v.status !== 'idle')
  const ids = given.length ? [...new Set(given)].map((id) => load(id).id) : (await active()).map((v) => v.id)
  if (!ids.length)
    return single(pick({ elapsedSec: 0, ready: [] }, 'elapsedSec ready'), `Nothing is running. See ${cmd('list')}`)
  const started = performance.now()
  const elapsedSec = () => Math.floor((performance.now() - started) / 1000)
  const timer = setInterval(
    () => process.stderr.write(`${JSON.stringify({ keepalive: true, elapsedSec: elapsedSec() })}\n`),
    KEEPALIVE_MS,
  )
  let previous: Set<string> | undefined
  try {
    for (;;) {
      const views = await Promise.all(ids.map((id) => look(load(id))))
      const stalled = new Set(views.filter((v) => v.stalled).map((v) => v.id))
      const newlyStalled = [...stalled].some((id) => previous && !previous.has(id))
      previous = stalled
      const idle = views.filter((v) => v.status === 'idle')
      const ready = views.filter((v) => v.status === 'idle' || v.stalled === true)
      const done = newlyStalled || (any ? idle.length > 0 : idle.length === views.length)
      const timedOut = !done && performance.now() - started >= (timeout ?? 50) * 1000
      if (!done && !timedOut) {
        await sleep(POLL_MS)
        continue
      }
      const final = pick(
        { timedOut, elapsedSec: elapsedSec(), ready: ready.map((v) => v.id) },
        'timedOut elapsedSec ready',
      )
      const lines = views.map((v) => pick(v, SESSION))
      const out = sessionLines(lines, nextWait(views, any, timeout), nest(final))
      return { ...out, lines: [...lines, final] }
    }
  } finally {
    clearInterval(timer)
  }
}

export async function read(id: string, full: boolean, events: boolean, since: number | undefined): Promise<Output> {
  let meta = load(id)
  let view = await look(meta)
  let log = store.readEvents(meta.id)
  const after = store.readMeta(meta.id)
  if (after && (after.turn !== meta.turn || after.status !== meta.status)) {
    meta = after
    view = await look(meta)
    log = store.readEvents(meta.id)
  }
  const prevEnd = log.findLast((e) => e.type === 'turn_end' && e.turn < meta.turn)?.seq
  if (events) return eventPage(meta, view, log, askedSince(since, prevEnd))
  const notices = log
    .filter(
      (e) =>
        e.type === 'notice' &&
        e.turn <= meta.turn &&
        (prevEnd !== undefined ? e.seq > prevEnd : e.turn === meta.turn || (meta.turn === 1 && e.turn === 0)),
    )
    .map((e) => ({ kind: e.kind, text: String(e.text).replace(/\s*\n\s*/g, ' ') }))
  const lastTurnSeq = log.findLast((e) => e.type === 'turn_end' || e.type === 'input')?.seq ?? 0
  const hsFail = log.findLast((e) => e.type === 'handshake_failed' && e.seq > lastTurnSeq)
  if (hsFail && meta.turn > 0) {
    notices.push({
      kind: String(hsFail.kind || 'error'),
      text: String(hsFail.detail || 'Session failed to resume.').replace(/\s*\n\s*/g, ' '),
    })
    if (hsFail.kind === 'session_lost') view = { ...view, canSend: false }
  }
  const reply = view.status === 'idle' && meta.lastTurn?.outcome !== undefined ? currentReply(meta) : null
  if (view.status === 'idle' && meta.lastTurn?.outcome === 'done' && reply === null) {
    notices.push({ kind: 'warning', text: `Reply file reply-${meta.lastTurn.n}.md is missing on disk.` })
  }
  const text = reply && (full ? reply.text : store.sliceHead(reply.text, DEFAULT_REPLY_CHARS))
  const shown = reply && { turn: reply.turn, chars: reply.text.length, shown: text?.length, file: reply.file }
  const blocks: Block[] = []
  if (notices.length) {
    blocks.push({
      name: 'notices',
      id: meta.id,
      pairs: [['count', notices.length]],
      lines: notices.map((n) => `${n.kind}: ${n.text}`),
    })
  }
  if (view.status === 'running') {
    if (view.thinking)
      blocks.push({ name: 'thinking', id: meta.id, pairs: [['turn', meta.turn]], lines: [view.thinking] })
    if (view.preview) blocks.push({ name: 'preview', id: meta.id, pairs: [['turn', meta.turn]], lines: [view.preview] })
  }
  if (shown)
    blocks.push({ name: 'reply', id: meta.id, pairs: pick(shown, 'turn chars shown file'), lines: [text ?? ''] })
  const live =
    view.status === 'running' && (view.thinking || view.preview)
      ? {
          turn: meta.turn,
          ...(view.thinking && { thinking: view.thinking }),
          ...(view.preview && { preview: view.preview }),
        }
      : undefined
  const extra = {
    ...(notices.length > 0 && { notices }),
    ...(live && { live }),
    ...(shown && { reply: { ...shown, text } }),
  }
  const next = shown && (shown.shown ?? 0) < shown.chars ? `${cmd(`read ${meta.id} --full`)}` : nextFor([view], 'read')
  return { ...sessionLines([pick(view, READ)], next, extra, [pick(view, READ_JSON)]), blocks }
}

export async function readTurns(ids: string[]): Promise<Output> {
  const uniqueIds = [...new Set(ids)]
  for (const id of uniqueIds) {
    try {
      store.sessionDir(id)
    } catch {
      fail('not_found', `There is no session "${id}". Check the id against list.`)
    }
  }
  const results = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        let meta = store.readMeta(id)
        if (!meta) return { ok: false as const }
        let view = await look(meta)
        let log = store.readEvents(meta.id)
        const after = store.readMeta(meta.id)
        if (after && (after.turn !== meta.turn || after.status !== meta.status)) {
          meta = after
          view = await look(meta)
          log = store.readEvents(meta.id)
        }
        const turns = summarizeTurns(log.slice(0, MAX_TURN_EVENTS))
        return {
          ok: true as const,
          view,
          row: { id: view.id, status: view.status, updatedAt: view.updatedAt, turns },
        }
      } catch (err) {
        return { ok: false as const, err }
      }
    }),
  )
  const entries = results.filter((r) => r.ok)
  if (!entries.length) {
    const firstErr = results.find((r): r is { ok: false; err: unknown } => !r.ok && 'err' in r)
    if (firstErr) throw firstErr.err
    load(uniqueIds[0] as string)
  }
  const views = entries.map((e) => e.view)
  const rows = entries.map((e) => e.row)
  const lines = rows.map((r) => pick({ id: r.id, status: r.status, turns: r.turns.length }, 'id status turns'))
  return { lines, json: { sessions: rows }, next: nextFor(views, 'list') }
}

function currentReply(meta: Meta): { turn: number; file: string; text: string } | null {
  if (meta.turn < 1) return null
  const name = `reply-${meta.turn}.md`
  const text = store.readReply(meta.id, name)
  return text === null ? null : { turn: meta.turn, file: path.join(store.sessionDir(meta.id), name), text }
}

const askedSince = (asked: number | undefined, prevEnd: number | undefined) => asked ?? prevEnd ?? 0

function eventPage(meta: Meta, view: View, log: store.EventRecord[], since: number): Output {
  const rest = log.filter((e) => e.seq > since)
  const shown = rest.slice(0, 200)
  const range = { from: shown[0]?.seq, to: shown.at(-1)?.seq }
  const nextSeq = range.to ?? since
  const more = rest.length > shown.length
  const out = single(pick({ id: meta.id, ...range, nextSeq, more }, 'id from to nextSeq more'), '')
  out.blocks = shown.length
    ? [{ name: 'events', id: meta.id, pairs: pick(range, 'from to'), lines: shown.map((e) => JSON.stringify(e)) }]
    : []
  out.next = more ? cmd(`read ${meta.id} --events --since ${nextSeq}`) : nextFor([view], 'read')
  return { ...out, json: { ...out.json, events: shown } }
}
