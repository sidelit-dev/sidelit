// Read-only session status projection combining persisted metadata, live progress, and worker liveness.
import { createHash } from 'node:crypto'
import type { LastTurn, Live, Meta, Status } from './store.ts'

export interface SessionView {
  id: string
  agent: string
  title: string | null
  ownerKey: string | null
  selfKey: string | null
  coordinator: string | null
  cwd: string
  addDirs?: string[]
  model: string | null
  effort: string | null
  requestedModel: string | null
  requestedEffort: string | null
  permission: Meta['permission']
  nativeId: string | null
  canSend: boolean
  status: Status
  lastTurn: LastTurn | null
  stalled?: true
  quietSec?: number
  noProgressSec?: number
  runningTools?: number
  preview?: string
  thinking?: string
  cleanup: 'confirmed' | 'unconfirmed' | null
  leftoverPid: number | null
  createdAt: string
  updatedAt: string
}

function ownerDigest(owner: string | null): string | null {
  return owner ? createHash('sha256').update(`sidelit-owner-v1:${owner}`).digest('hex').slice(0, 16) : null
}

export function viewOf(meta: Meta, live: Live | null, alive: boolean, now: number): SessionView {
  const view: SessionView = {
    id: meta.id,
    agent: meta.agent,
    title: meta.title,
    ownerKey: ownerDigest(meta.owner),
    selfKey: ownerDigest(meta.nativeId),
    coordinator: meta.coordinator ?? null,
    cwd: meta.cwd,
    ...(meta.addDirs?.length && { addDirs: meta.addDirs }),
    model: meta.lastTurn?.model ?? meta.observed?.model ?? meta.model,
    effort: meta.lastTurn?.effort ?? meta.observed?.effort ?? meta.effort,
    requestedModel: meta.model,
    requestedEffort: meta.effort,
    permission: meta.permission,
    nativeId: meta.nativeId,
    canSend: alive || meta.turn === 0 || meta.nativeId !== null,
    status: meta.status,
    lastTurn: meta.lastTurn,
    cleanup: meta.cleanup,
    leftoverPid: meta.leftoverPid,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  }
  if (meta.status !== 'idle' && !alive) {
    if (meta.status === 'starting' && meta.lastTurn?.outcome !== undefined) return { ...view, status: 'idle' }
    const started = { startedAt: meta.lastTurn?.startedAt ?? meta.updatedAt, tools: meta.lastTurn?.tools ?? 0 }
    const lastTurn: LastTurn =
      meta.turn === 0
        ? { n: 0, outcome: 'error', kind: 'crashed', hint: 'Start a new session.', ...started }
        : {
            n: meta.turn,
            outcome: 'interrupted',
            hint: 'Check the session before continuing.',
            ...started,
            ...(meta.lastTurn?.model && { model: meta.lastTurn.model }),
          }
    return { ...view, status: 'idle', lastTurn }
  }
  if (meta.status !== 'running' || !alive || !live || live.turn !== meta.turn) return view
  const noProgressSec = Math.floor((now - Date.parse(live.lastProgressAt)) / 1000)
  const stalled =
    meta.stallAfterSec !== null && live.runningTools === 0 && noProgressSec > meta.stallAfterSec ? true : undefined
  return {
    ...view,
    ...(stalled && { stalled }),
    quietSec: Math.floor((now - Date.parse(live.lastFrameAt)) / 1000),
    noProgressSec,
    runningTools: live.runningTools,
    ...(live.preview && { preview: live.preview.slice(-2000) }),
    ...(live.thinking && { thinking: live.thinking }),
  }
}
