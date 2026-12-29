// Single-session state machine over the protocol layer: starting -> idle <-> running, one turn at a time.
import * as p from '../protocol/index.ts'
import type { SendBody, SendReply } from './control.ts'
import * as store from './store.ts'

export type SessionOptions = { agent: p.Agent; meta: store.Meta; scratchDir: string }

export class SessionError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface SessionHandle {
  send(body: SendBody): Promise<SendReply>
  stop(ifIdleTurn?: number): Promise<void>
  readonly ready: Promise<void>
  readonly ended: Promise<void>
  close(): Promise<void>
}

type Ending = Pick<store.LastTurn, 'outcome' | 'kind' | 'detail' | 'hint'>

const now = () => new Date().toISOString()
const busy = (message: string) => new SessionError('busy', message)
const NO_WORKER = { status: 'idle', workerPid: null, port: null, token: null } as const

function sliceHead(s: string, max: number): string {
  if (s.length <= max) return s
  const end = max > 0 && s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max
  return s.slice(0, end)
}

function sliceTail(s: string, max: number): string {
  if (s.length <= max) return s
  let start = s.length - max
  if (s.charCodeAt(start) >= 0xdc00 && s.charCodeAt(start) <= 0xdfff) start += 1
  return s.slice(start)
}

export function startSession(options: SessionOptions): SessionHandle {
  const { agent, meta, scratchDir } = options
  const id = meta.id
  const priorObserved = meta.nativeId !== null ? (meta.observed ?? null) : null
  meta.observed = priorObserved
  const ready = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  void ready.promise.catch(() => {})

  const initialEvents = store.readEvents(id)
  let seq = initialEvents.at(-1)?.seq ?? 0
  let priorUsage: { inputTokens: number; outputTokens: number } | undefined
  if (meta.nativeId !== null) {
    let baseIdx = -1
    for (let i = initialEvents.length - 1; i >= 0; i--) {
      const e = initialEvents[i]
      if (e?.type !== 'turn_end') continue
      if (typeof e.nativeId === 'string' && e.nativeId !== meta.nativeId) {
        baseIdx = i
        break
      }
      if (typeof e.threadTotal !== 'object' || e.threadTotal === null || Array.isArray(e.threadTotal)) continue
      const t = e.threadTotal as Record<string, unknown>
      if (typeof t.inputTokens === 'number' && Number.isFinite(t.inputTokens)) {
        priorUsage = {
          inputTokens: t.inputTokens,
          outputTokens: typeof t.outputTokens === 'number' && Number.isFinite(t.outputTokens) ? t.outputTokens : 0,
        }
        baseIdx = i
        break
      }
    }
    let deltaInput = 0
    let deltaOutput = 0
    for (let j = baseIdx + 1; j < initialEvents.length; j++) {
      const e = initialEvents[j]
      if (e?.type !== 'turn_end' || typeof e.usage !== 'object' || e.usage === null) continue
      if (typeof e.nativeId === 'string' && e.nativeId !== meta.nativeId) continue
      const u = e.usage as Record<string, unknown>
      if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) deltaInput += u.inputTokens
      if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) deltaOutput += u.outputTokens
    }
    if (priorUsage) {
      priorUsage.inputTokens += deltaInput
      priorUsage.outputTokens += deltaOutput
    } else if (deltaInput + deltaOutput > 0) {
      priorUsage = { inputTokens: deltaInput, outputTokens: deltaOutput }
    }
  }
  let phase: 'handshake' | 'open' | 'stopping' | 'ended' = 'handshake'
  let turnOpen = false
  let turnDelivered = false
  let pendingSend: ({ turn: number; delivered?: true } & PromiseWithResolvers<SendReply>) | undefined
  let turnPrevSelection: { model: string | null; effort: string | null; observed: store.Meta['observed'] } | undefined
  let turnThreadTotal: { inputTokens: number; outputTokens: number } | undefined
  let reply = ''
  let commentary = ''
  let preview = ''
  let live: store.Live = { turn: meta.turn, lastFrameAt: now(), lastProgressAt: now(), runningTools: 0 }
  let liveAt = -Infinity
  let liveTimer: ReturnType<typeof setTimeout> | undefined
  let stopping: Promise<void> | undefined
  let finishError: SessionError | undefined
  let stopEnding: Ending = { outcome: 'stopped' }
  const handshakeObserved: { model?: string; effort?: string } = {}
  const runningTools = new Set<string>()

  const save = () => store.writeMeta(Object.assign(meta, { updatedAt: now() }))

  function write(type: string, fields: Record<string, unknown>): void {
    store.appendEvent(id, { seq: ++seq, ts: now(), turn: meta.turn, type, ...fields })
    Object.assign(live, { lastProgressAt: now(), thinking: undefined })
  }

  function clearLiveTimer() {
    if (!liveTimer) return
    clearTimeout(liveTimer)
    liveTimer = undefined
  }

  function touchLive(force = false) {
    if (!turnOpen) return
    const t = performance.now()
    if (!force && t - liveAt < 1000) {
      liveTimer ??= setTimeout(
        () => {
          liveTimer = undefined
          touchLive(true)
        },
        Math.max(1, Math.ceil(1000 - (t - liveAt))),
      ).unref()
      return
    }
    clearLiveTimer()
    liveAt = t
    const shown = preview || reply || commentary
    try {
      store.writeLive(id, {
        ...live,
        runningTools: runningTools.size,
        ...(shown && { preview: sliceTail(shown, 2000) }),
      })
    } catch {}
  }

  function finishTurn(ending: Ending) {
    clearLiveTimer()
    if (!turnOpen || !meta.lastTurn) return
    if (ending.outcome !== 'done' && !turnDelivered && turnPrevSelection) Object.assign(meta, turnPrevSelection)
    const turn: store.LastTurn = { ...meta.lastTurn, ...ending, endedAt: now() }
    const threadTotal = turnThreadTotal
    if (reply) store.writeReply(id, turn.n, reply)
    Object.assign(meta, { lastTurn: turn, status: 'idle' })
    turnOpen = false
    turnDelivered = false
    turnPrevSelection = undefined
    turnThreadTotal = undefined
    commentary = preview = ''
    save()
    const { outcome, kind, detail, hint, usage, context, model } = turn
    write('turn_end', {
      outcome,
      kind,
      detail,
      hint,
      usage,
      ...(context && { context }),
      model,
      ...(meta.nativeId && { nativeId: meta.nativeId }),
      ...(threadTotal && { threadTotal }),
    })
  }

  function resolvePending(current: NonNullable<typeof pendingSend>, value: SendReply) {
    if (pendingSend !== current) return
    pendingSend = undefined
    current.resolve(value)
  }

  function rejectPending(error: Error) {
    if (!pendingSend) return
    const current = pendingSend
    pendingSend = undefined
    current.reject(error)
  }

  function failStorage(error: unknown) {
    if (phase === 'ended') return
    clearLiveTimer()
    const detail = `Could not write the session files: ${(error as Error).message}`
    reply = commentary = ''
    ready.reject(new SessionError('error', detail))
    try {
      finishTurn({ outcome: 'error', kind: 'other', detail })
    } catch {}
    rejectPending(new SessionError('error', detail))
    if (phase !== 'stopping') void shutDown({ outcome: 'interrupted', detail })
  }

  function guard<A extends unknown[]>(handle: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      try {
        handle(...args)
      } catch (error) {
        failStorage(error)
      }
    }
  }

  async function finish(closed: p.Closed) {
    phase = 'ended'
    const newPid = closed.cleanup === 'unconfirmed' && closed.root === 'alive' ? closed.rootPid : null
    const pids = [...new Set([...store.aliveLeftovers(meta), ...(newPid !== null ? [newPid] : [])])]
    try {
      Object.assign(meta, {
        cleanup: pids.length > 0 ? 'unconfirmed' : closed.cleanup,
        leftoverPid: pids[0] ?? null,
        ...NO_WORKER,
      })
      if (pids.length > 1) meta.leftoverPids = pids
      else delete meta.leftoverPids
      save()
    } catch (error) {
      finishError = new SessionError('error', `Could not write the session files: ${(error as Error).message}`)
    }
    ended.resolve()
  }

  function shutDown(ending: Ending): Promise<void> {
    clearLiveTimer()
    stopping ??= (async () => {
      if (phase === 'handshake') ready.reject(new SessionError('error', 'The session stopped during startup.'))
      phase = 'stopping'
      stopEnding = ending
      const closed = await session.close()
      guard(() => finishTurn(ending))()
      rejectPending(new SessionError('error', 'The session ended before the prompt was delivered.'))
      await finish(closed)
    })()
    return stopping
  }

  const sink: p.Sink = {
    ready: guard(({ nativeId, resumable }) => {
      if (phase !== 'handshake') return
      phase = 'open'
      const obsModel = handshakeObserved.model ?? priorObserved?.model
      const obsEffort = handshakeObserved.effort ?? priorObserved?.effort
      const obs = { ...(obsModel && { model: obsModel }), ...(obsEffort && { effort: obsEffort }) }
      meta.observed = obs.model || obs.effort ? obs : null
      Object.assign(meta, { nativeId: resumable ? nativeId : null, status: 'idle' })
      save()
      ready.resolve()
    }),
    delivered: guard(() => {
      const current = pendingSend
      if (!current || current.delivered) return
      current.delivered = true
      turnDelivered = true
      queueMicrotask(() => resolvePending(current, { turn: current.turn }))
    }),
    event: guard((event) => {
      if (event.type === 'text') {
        const cut = event.text.length > p.MAX_TEXT_CHARS
        const text = cut ? `${sliceHead(event.text, p.MAX_TEXT_CHARS - 19)}\n[Reply truncated.]` : event.text
        write('text', { text, ...(event.commentary && { commentary: true }), ...(!turnOpen && { afterTurn: true }) })
        if (turnOpen && text.trim()) {
          if (event.commentary) commentary = text
          else reply = text
        }
        preview = ''
        return touchLive(Boolean(turnOpen && text.trim()))
      } else if (event.type === 'tool') {
        const { key, status } = event
        const extra =
          event.status === 'started'
            ? { detail: event.detail !== undefined ? sliceHead(event.detail, 2000) : undefined }
            : { ms: event.ms }
        write('tool', { key, name: sliceHead(event.name, 200), status, ...extra })
        const before = runningTools.size
        if (status !== 'started') runningTools.delete(key)
        else if (turnOpen && meta.lastTurn) {
          if (reply) {
            commentary = reply
            reply = ''
          }
          meta.lastTurn.tools += 1
          runningTools.add(key)
          save()
        }
        // Flush immediately across 0 <-> >0 transitions so fast tools never leave runningTools stuck >0.
        return touchLive((before === 0) !== (runningTools.size === 0))
      } else {
        write('notice', { kind: event.kind, text: sliceHead(event.text, 2000) })
      }
      touchLive()
    }),
    progress: guard(({ thinking, preview: shown, active }) => {
      live.lastFrameAt = now()
      if (active) live.lastProgressAt = now()
      if (shown !== undefined && shown !== preview) {
        preview = shown
        Object.assign(live, { lastProgressAt: now(), thinking: undefined })
      }
      const thought = thinking !== undefined ? sliceTail(thinking, 600) : undefined
      if (thought && thought !== live.thinking) Object.assign(live, { lastProgressAt: now(), thinking: thought })
      touchLive()
    }),
    settings: guard(({ model, effort, stallAfterSec }) => {
      let changed = stallAfterSec !== undefined
      if (stallAfterSec !== undefined) meta.stallAfterSec = stallAfterSec
      if (turnOpen && (model || effort)) {
        meta.observed = { ...meta.observed, ...(model && { model }), ...(effort && { effort }) }
        if (meta.lastTurn) Object.assign(meta.lastTurn, model && { model }, effort && { effort })
        changed = true
      } else if (!turnOpen && phase === 'handshake') {
        if (model && (meta.model === null || model === meta.model)) handshakeObserved.model = model
        if (effort && (meta.effort === null || effort === meta.effort)) handshakeObserved.effort = effort
      }
      if (changed) save()
    }),
    usage: guard((usage, threadTotal) => {
      if (!turnOpen || !meta.lastTurn || !store.validUsage(usage)) return
      meta.lastTurn.usage = usage
      turnThreadTotal = threadTotal
    }),
    context: guard((fill) => {
      if (!turnOpen || !meta.lastTurn || !store.validContext(fill)) return
      meta.lastTurn.context = fill
    }),
    turnEnd: guard((end) => {
      if (!turnOpen) return
      if (phase === 'stopping') return finishTurn({ ...stopEnding, ...(end.detail && { detail: end.detail }) })
      if (end.reason !== 'done') {
        if (end.unsent) turnDelivered = false
        finishTurn({ outcome: 'error', kind: end.kind, detail: end.detail, hint: end.hint })
        if (pendingSend?.delivered && end.unsent)
          resolvePending(pendingSend, {
            turn: pendingSend.turn,
            unsent: { kind: end.kind, detail: end.detail, ...(end.dirty && { dirty: true }) },
          })
        return
      }
      if (reply) return finishTurn({ outcome: 'done' })
      const detail = end.detail ?? 'The turn ended without a reply.'
      finishTurn({ outcome: 'error', kind: 'other', detail, hint: end.hint })
    }),
    closed: guard((error) => {
      if (phase === 'ended' || phase === 'stopping') return
      if (phase === 'handshake') {
        const failure = { kind: error.kind, detail: error.message }
        write('handshake_failed', failure)
        if (meta.turn === 0) meta.lastTurn = { n: 0, outcome: 'error', ...failure, startedAt: now(), tools: 0 }
        save()
        ready.reject(error)
      } else if (turnOpen) {
        finishTurn({ outcome: 'error', kind: error.kind, detail: error.message })
      }
      rejectPending(new SessionError(error.kind === 'auth' ? 'auth' : 'error', error.message))
      phase = 'stopping'
      stopping = session.close().then(finish)
    }),
  }

  const session = agent.open(
    {
      cwd: meta.cwd,
      ...(meta.addDirs?.length && { addDirs: meta.addDirs }),
      permission: meta.permission,
      resumeId: meta.nativeId ?? undefined,
      title: meta.title ?? undefined,
      client: { name: 'sidelit_skill', version: p.VERSION },
      webSearch: true,
      scratchDir,
      ...(priorUsage && { priorUsage }),
    },
    sink,
  )

  return {
    ready: ready.promise,
    ended: ended.promise,
    async send(body) {
      if (phase === 'stopping' || phase === 'ended') throw busy('The session is stopping.')
      if (phase === 'handshake' || pendingSend) throw busy('The session is starting; try again in a moment.')
      if (turnOpen) throw busy('The session is running. Wait for it to finish, or stop it first.')
      const clearObserved = (key: 'model' | 'effort') => {
        if (!meta.observed || !(key in meta.observed)) return
        const next: { model?: string; effort?: string } = { ...meta.observed }
        delete next[key]
        meta.observed = next.model || next.effort ? next : null
      }
      const prevSelection = {
        model: meta.model,
        effort: meta.effort,
        observed: meta.observed ? { ...meta.observed } : meta.observed,
      }
      const deferred = Promise.withResolvers<SendReply>()
      try {
        turnPrevSelection = prevSelection
        if (body.model !== undefined && body.model !== meta.model) {
          // Naming the model that already runs is no switch: what was observed of it still holds.
          if (body.model !== meta.observed?.model) {
            clearObserved('model')
            if (body.effort === undefined) {
              // Effort levels differ by model, so one chosen for the old model must not follow to the new one.
              meta.effort = null
              clearObserved('effort')
            }
          }
          meta.model = body.model
        }
        if (body.effort !== undefined && body.effort !== meta.effort) {
          meta.effort = body.effort
          clearObserved('effort')
        }
        meta.turn += 1
        meta.status = 'running'
        meta.lastTurn = {
          n: meta.turn,
          startedAt: now(),
          tools: 0,
          ...(meta.observed?.model && { model: meta.observed.model }),
          ...(meta.observed?.effort && { effort: meta.observed.effort }),
        }
        turnOpen = true
        turnDelivered = false
        turnThreadTotal = undefined
        reply = commentary = preview = ''
        runningTools.clear()
        live = { turn: meta.turn, lastFrameAt: now(), lastProgressAt: now(), runningTools: 0 }
        save()
        write('input', { text: body.text })
        touchLive(true)
        pendingSend = { turn: meta.turn, ...deferred }
      } catch (error) {
        failStorage(error)
        throw new SessionError('error', `Could not write the session files: ${(error as Error).message}`)
      }
      try {
        session.prompt(body.text, {
          ...(meta.model && { model: meta.model }),
          ...(meta.effort && { effort: meta.effort }),
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        pendingSend = undefined
        guard(() => finishTurn({ outcome: 'error', kind: 'other', detail }))()
        throw new SessionError('error', detail)
      }
      return deferred.promise
    },
    stop: async (ifIdleTurn) => {
      if (ifIdleTurn !== undefined && (turnOpen || meta.turn !== ifIdleTurn)) return
      await shutDown({ outcome: 'stopped' })
      if (finishError) throw finishError
    },
    close: () => shutDown({ outcome: 'interrupted', detail: 'The worker was terminated.' }),
  }
}
